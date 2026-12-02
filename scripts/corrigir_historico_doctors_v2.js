// Corrige tab_prontuario_legado com os 2 bugs achados na extração anterior (ver skill
// doctors-medicamentos-btrieve / padroes.md seção 64, achado 2026-12-01):
//  1. Campo sem rótulo no final da consulta (NotaSemRotulo) era descartado - agora
//     preenche essa coluna pra quem já foi importado.
//  2. 2 casos reais de 2 consultas (médicos diferentes) no MESMO dia que tinham sido
//     mescladas numa única linha - são separadas em 2 registros de verdade.
//
// Fonte: Historico_Clinico_Completo.xlsx REGERADO (790 linhas, era 780) via
// Build-HistoricoCompleto.ps1 corrigido.
//
// Uso:
//   node scripts/corrigir_historico_doctors_v2.js            → dry-run
//   node scripts/corrigir_historico_doctors_v2.js --commit    → grava

const fs = require('fs')
const path = require('path')
const xlsx = require('xlsx')
const { Pool } = require('pg')

require('dotenv').config({ path: path.join(__dirname, '..', '.env.local') })

const DOCTORS_DIR = 'C:\\Linx\\cliente\\hiiltcor\\DOCTORS'
const DB_NAME = 'hiitcor'
const COMMIT = process.argv.includes('--commit')

const MEDICO_POR_TOKEN = {
  JOSE: 'JOSE VICENTE TONIN JUNIOR', WENDELL: 'WENDELL SUBTIL RODRIGUES', MARCIO: 'MARCIO MOTA E SILVA',
  JOAO: 'JOAO ANTONIO S. NETO', HUMBERTO: 'HUMBERTO DE SOUSA PIRES FILHO', MAEVE: 'MAEVE ASSIS VENDITI',
  CARINE: 'CARINE VILELA FERREIRA BORGES', MILTON: 'MILTON PINTO DE ALMEIDA CASTRO NETO',
}
function stripAcentos(s) { return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '') }
function limpar(v) { if (v == null) return null; const s = stripAcentos(String(v)).toUpperCase().replace(/\s+/g, ' ').trim(); return s || null }
function stripPrefixoDr(nome) { return String(nome || '').replace(/^DRA?\.?\s+/i, '').trim() }
function brToIso(s) { const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(s || '').trim()); if (!m) return null; return `${m[3]}-${m[2]}-${m[1]}` }
function resolverMedico(nomeOrigem) {
  const token = String(nomeOrigem || '').trim().split(/\s+/)[0]?.toUpperCase()
  return token ? (MEDICO_POR_TOKEN[token] || null) : null
}

const CAMPO_HISTORICO_PARA_COLUNA = {
  'Queixas:': 'queixas', 'HDA:': 'hda', 'Antecedentes familiares:': 'antecedentes_familiares',
  'Antecedentes pessoais:': 'antecedentes_pessoais', 'Hábitos:': 'habitos', 'Alergias:': 'alergias',
  'Exame físico:': 'exame_fisico', 'Altura:': 'altura', 'Peso:': 'peso', 'Pressão:': 'pressao', 'FC:': 'fc',
  'Exames:': 'exames', 'ECG:': 'ecg', 'RX:': 'rx', 'Teste esforço:': 'teste_esforco', 'Diagnóstico:': 'diagnostico',
  'Medicação:': 'medicacao', 'Outras condutas:': 'outras_condutas', 'RESUMO HISTÓRIA ANTERIOR': 'resumo_historia_anterior',
  'Resumo HDA:': 'resumo_hda', 'Hábitos alimentares:': 'habitos_alimentares', 'Fatos importantes:': 'fatos_importantes',
  'MEDICAÇÕES EM USO:': 'medicacoes_em_uso', 'HDX DIAGNÓSTICA:': 'hdx_diagnostica', 'Exames solicitados': 'exames_solicitados',
  'Assinatura:': 'assinatura', 'Procedimento cirúrgico:': 'procedimento_cirurgico', 'PA:': 'pa', 'IMC:': 'imc',
  'Laboratório:': 'laboratorio', 'Outros:': 'outros', 'Observações:': 'observacoes', 'Risco:': 'risco',
  'NotaSemRotulo': 'nota_sem_rotulo',
}

async function main() {
  const wbHist = xlsx.readFile(path.join(DOCTORS_DIR, 'Historico_Clinico_Completo.xlsx'))
  const histRows = xlsx.utils.sheet_to_json(wbHist.Sheets[wbHist.SheetNames[0]], { defval: '' })
  const historicoPorCodigo = new Map()
  for (const h of histRows) {
    const cod = String(h['CodigoPaciente'])
    if (!historicoPorCodigo.has(cod)) historicoPorCodigo.set(cod, [])
    historicoPorCodigo.get(cod).push(h)
  }

  const pool = new Pool({
    host: process.env.PG_HOST, port: Number(process.env.PG_PORT) || 5432,
    user: process.env.PG_USER, password: process.env.PG_PASSWORD,
    database: DB_NAME, ssl: process.env.PG_SSL === 'false' ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: 10_000,
  })
  const client = await pool.connect()

  try {
    const { rows: empresas } = await client.query('SELECT id FROM tab_empresa')
    const empresaId = empresas[0].id

    const { rows: profissionais } = await client.query(`SELECT id, nome FROM tab_pessoa WHERE ind_profissional = true`)
    const profissionalPorNome = new Map(profissionais.map(p => [limpar(stripPrefixoDr(p.nome)), p.id]))

    const { rows: existentes } = await client.query(
      `SELECT id, paciente_id, origem_codigo_paciente, TO_CHAR(data_consulta,'YYYY-MM-DD') data, nota_sem_rotulo
       FROM tab_prontuario_legado WHERE origem_sistema = 'DOCTORS' AND origem_codigo_paciente IS NOT NULL`,
    )
    const existentesPorCodData = new Map() // "codigo|data" -> [rows]
    for (const e of existentes) {
      const key = `${e.origem_codigo_paciente}|${e.data}`
      if (!existentesPorCodData.has(key)) existentesPorCodData.set(key, [])
      existentesPorCodData.get(key).push(e)
    }

    const backfillSimples = [] // 1 pra 1: só UPDATE nota_sem_rotulo
    const splitNecessario = [] // N extração > N banco: precisa apagar e reinserir

    for (const [codigo, linhasNovas] of historicoPorCodigo) {
      // agrupa as linhas novas por data (pode ter mais de 1 bloco no mesmo dia)
      const porData = new Map()
      for (const h of linhasNovas) {
        const dataIso = brToIso(h['Data'])
        if (!dataIso) continue
        if (!porData.has(dataIso)) porData.set(dataIso, [])
        porData.get(dataIso).push(h)
      }
      for (const [dataIso, blocos] of porData) {
        const key = `${codigo}|${dataIso}`
        const dbRows = existentesPorCodData.get(key) || []
        if (dbRows.length === 0) continue // não importado ainda (fora do escopo deste patch)
        if (blocos.length === dbRows.length) {
          // caso comum: 1 bloco novo <-> 1 linha no banco (ou N<->N, não esperado além de 1)
          for (let i = 0; i < blocos.length; i++) {
            const notaNova = String(blocos[i]['NotaSemRotulo'] || '').trim()
            if (notaNova && !dbRows[i].nota_sem_rotulo) {
              backfillSimples.push({ id: dbRows[i].id, nota: notaNova, codigo, data: dataIso })
            }
          }
        } else {
          splitNecessario.push({ codigo, data: dataIso, blocos, dbRows })
        }
      }
    }

    console.log('='.repeat(70))
    console.log('CORREÇÃO v2 — NotaSemRotulo + split de consultas no mesmo dia')
    console.log('='.repeat(70))
    console.log(`Backfill simples (só preenche NotaSemRotulo): ${backfillSimples.length}`)
    console.log(`Casos que precisam split (apagar linha mesclada + reinserir separado): ${splitNecessario.length}`)
    for (const s of splitNecessario) {
      console.log(`  codigo=${s.codigo} data=${s.data}: ${s.dbRows.length} linha(s) no banco -> ${s.blocos.length} consulta(s) reais`)
    }

    if (!COMMIT) {
      console.log('\n[DRY-RUN] Nenhuma gravação feita no banco. Rode com --commit para gravar.')
      return
    }

    await client.query('BEGIN')
    try {
      for (const b of backfillSimples) {
        await client.query('UPDATE tab_prontuario_legado SET nota_sem_rotulo = $1 WHERE id = $2', [b.nota, b.id])
      }
      for (const s of splitNecessario) {
        const pacienteId = s.dbRows[0].paciente_id
        for (const row of s.dbRows) {
          await client.query('DELETE FROM tab_prontuario_legado WHERE id = $1', [row.id])
        }
        for (const h of s.blocos) {
          const medicoNomeOrigem = h['Medico'] || null
          const profissionalId = resolverMedico(medicoNomeOrigem)
            ? profissionalPorNome.get(limpar(resolverMedico(medicoNomeOrigem))) || null
            : null
          const colunas = {}
          for (const [campoOrigem, coluna] of Object.entries(CAMPO_HISTORICO_PARA_COLUNA)) {
            const v = String(h[campoOrigem] ?? '').trim()
            colunas[coluna] = v || null
          }
          const nomesColunas = ['empresa_id', 'paciente_id', 'profissional_id', 'profissional_nome_origem', 'data_consulta', 'tipo_consulta', 'origem_sistema', 'origem_codigo_paciente', ...Object.values(CAMPO_HISTORICO_PARA_COLUNA)]
          const valores = [
            empresaId, pacienteId, profissionalId, medicoNomeOrigem, brToIso(h['Data']), h['TipoConsulta'] || null, 'DOCTORS', Number(s.codigo),
            ...Object.values(CAMPO_HISTORICO_PARA_COLUNA).map(coluna => colunas[coluna]),
          ]
          const placeholders = nomesColunas.map((_, i) => `$${i + 1}`).join(', ')
          await client.query(`INSERT INTO tab_prontuario_legado (${nomesColunas.join(', ')}) VALUES (${placeholders})`, valores)
        }
        console.log(`[OK split] codigo=${s.codigo} data=${s.data}: recriado com ${s.blocos.length} consulta(s) separadas`)
      }
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    }
    console.log(`\n[COMMIT] ${backfillSimples.length} registros com NotaSemRotulo preenchida; ${splitNecessario.length} casos de mesmo-dia separados corretamente.`)
  } finally {
    client.release()
    await pool.end()
  }
}

main().catch((err) => { console.error('ERRO:', err.message); process.exit(1) })
