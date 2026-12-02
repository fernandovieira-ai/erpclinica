// Corrige duplicidade de cadastro criada por scripts/importar_pacientes_historico_doctors.js:
// a checagem original só comparava nome+nascimento contra tab_pessoa, e por isso não
// reconheceu pacientes que já tinham cadastro "rápido" feito pela recepção (sem CPF,
// quase sempre sem data de nascimento real) — criou um cadastro NOVO em vez de anexar
// o histórico no já existente. Achado com validação real (fotos da tela do DOCTORS):
// "KELY CRISTINA MORAES ARANTES MARTINS" tinha 2 agendamentos reais (ATENDIDO) no
// cadastro antigo, e ganhou um 2º cadastro vazio com o histórico legado.
//
// Para cada nome em scripts/relatorio_import_doctors_hiiltcor.json que também existe em
// outro id de tab_pessoa (nome idêntico, mesmo banco), e esse outro id tem agendamento
// real (prova de ser o cadastro "vivo"):
//  1. copia os campos vazios do cadastro vivo (cpf/nascimento/endereço/...) a partir do
//     cadastro novo (COALESCE — nunca sobrescreve dado que já existia)
//  2. move tab_prontuario_legado do cadastro novo pro cadastro vivo
//  3. apaga o cadastro novo (duplicado), já confirmado sem nenhuma outra referência
//
// Uso:
//   node scripts/corrigir_duplicatas_import_doctors.js            → dry-run
//   node scripts/corrigir_duplicatas_import_doctors.js --commit    → corrige de fato

const fs = require('fs')
const path = require('path')
const { Pool } = require('pg')

require('dotenv').config({ path: path.join(__dirname, '..', '.env.local') })

const DB_NAME = 'hiitcor'
const COMMIT = process.argv.includes('--commit')

async function main() {
  const logPath = path.join(__dirname, 'relatorio_import_doctors_hiiltcor.json')
  const log = JSON.parse(fs.readFileSync(logPath, 'utf-8'))

  const pool = new Pool({
    host: process.env.PG_HOST, port: Number(process.env.PG_PORT) || 5432,
    user: process.env.PG_USER, password: process.env.PG_PASSWORD,
    database: DB_NAME, ssl: process.env.PG_SSL === 'false' ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: 10_000,
  })
  const client = await pool.connect()

  try {
    const duplicatas = []
    for (const p of log.pessoas_criadas) {
      const { rows } = await client.query(
        'SELECT id FROM tab_pessoa WHERE nome = $1 AND id != $2',
        [p.nome, p.paciente_id],
      )
      for (const row of rows) {
        const { rows: agRows } = await client.query('SELECT COUNT(*) FROM tab_agendamento WHERE paciente_id = $1', [row.id])
        if (Number(agRows[0].count) > 0) {
          // confirmar que o cadastro novo não tem NENHUMA outra referência além do histórico legado
          const { rows: checks } = await client.query(
            `SELECT
               (SELECT COUNT(*) FROM tab_agendamento WHERE paciente_id = $1) AS ag,
               (SELECT COUNT(*) FROM tab_recebimento_consulta WHERE paciente_id = $1) AS rec,
               (SELECT COUNT(*) FROM tab_prontuario WHERE paciente_id = $1) AS pront`,
            [p.paciente_id],
          )
          const c = checks[0]
          if (Number(c.ag) > 0 || Number(c.rec) > 0 || Number(c.pront) > 0) {
            console.log(`[PULANDO - não é seguro] ${p.nome} (novo id ${p.paciente_id}) tem referências próprias além do histórico legado - revisar manualmente`)
            continue
          }
          duplicatas.push({ nome: p.nome, idNovo: p.paciente_id, idVivo: row.id, agendamentosDoVivo: agRows[0].count })
        }
      }
    }

    console.log('='.repeat(70))
    console.log('CORREÇÃO DE DUPLICATAS — import DOCTORS (hiiltcor)')
    console.log('='.repeat(70))
    console.log(`Duplicatas confirmadas (cadastro vivo com agendamento real): ${duplicatas.length}`)
    console.log(duplicatas.map(d => `  ${d.nome}: novo id ${d.idNovo} -> cadastro vivo id ${d.idVivo} (${d.agendamentosDoVivo} agendamento(s))`).join('\n'))

    if (!COMMIT) {
      console.log('\n[DRY-RUN] Nenhuma gravação feita no banco. Rode com --commit para corrigir.')
      return
    }

    const resultado = { data_execucao: new Date().toISOString(), correcoes: [] }
    await client.query('BEGIN')
    try {
      for (const d of duplicatas) {
        const { rows: novoRows } = await client.query(
          `SELECT cpf_cnpj, data_nascimento, logradouro, cidade, uf, cep, telefone, profissao, naturalidade, pai_nome, mae_nome
           FROM tab_pessoa WHERE id = $1`,
          [d.idNovo],
        )
        const n = novoRows[0]
        const { rows: movidos } = await client.query(
          'UPDATE tab_prontuario_legado SET paciente_id = $1 WHERE paciente_id = $2 RETURNING id',
          [d.idVivo, d.idNovo],
        )
        // apaga o duplicado ANTES de atualizar o vivo - senão o UNIQUE de cpf_cnpj
        // rejeita o UPDATE enquanto os dois registros ainda têm o mesmo CPF ao mesmo tempo.
        await client.query('DELETE FROM tab_pessoa WHERE id = $1', [d.idNovo])
        await client.query(
          `UPDATE tab_pessoa SET
             cpf_cnpj = COALESCE(cpf_cnpj, $1), data_nascimento = COALESCE(data_nascimento, $2),
             logradouro = COALESCE(logradouro, $3), cidade = COALESCE(cidade, $4), uf = COALESCE(uf, $5),
             cep = COALESCE(cep, $6), telefone = COALESCE(telefone, $7), profissao = COALESCE(profissao, $8),
             naturalidade = COALESCE(naturalidade, $9), pai_nome = COALESCE(pai_nome, $10), mae_nome = COALESCE(mae_nome, $11)
           WHERE id = $12`,
          [n.cpf_cnpj, n.data_nascimento, n.logradouro, n.cidade, n.uf, n.cep, n.telefone, n.profissao, n.naturalidade, n.pai_nome, n.mae_nome, d.idVivo],
        )
        resultado.correcoes.push({ nome: d.nome, id_duplicado_removido: d.idNovo, id_vivo_mantido: d.idVivo, prontuarios_movidos: movidos.map(r => r.id) })
        console.log(`[OK] ${d.nome}: prontuarios ${movidos.map(r => r.id).join(',')} movidos pra id ${d.idVivo}; id ${d.idNovo} removido`)
      }
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    }

    const outPath = path.join(__dirname, 'relatorio_correcao_duplicatas_doctors_hiiltcor.json')
    fs.writeFileSync(outPath, JSON.stringify(resultado, null, 2), 'utf-8')
    console.log(`\n[COMMIT] ${resultado.correcoes.length} duplicatas corrigidas. Log salvo em: ${outPath}`)
  } finally {
    client.release()
    await pool.end()
  }
}

main().catch((err) => { console.error('ERRO:', err.message); process.exit(1) })
