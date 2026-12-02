import { NextRequest, NextResponse } from 'next/server'
import { getSession, isAdmin } from '@/lib/auth/session'
import { getDb } from '@/lib/db'

// GET /api/clinica/prontuario-legado?paciente_id=X
// Somente leitura - registros importados de sistema legado, sem agendamento.
export async function GET(req: NextRequest) {
  const session = await getSession(req)
  if (!session) return NextResponse.json({ erro: 'Não autenticado' }, { status: 401 })
  if (!isAdmin(session)) return NextResponse.json({ erro: 'Sem permissão' }, { status: 403 })

  const pacienteId = req.nextUrl.searchParams.get('paciente_id')
  if (!pacienteId) {
    return NextResponse.json({ erro: 'Informe paciente_id' }, { status: 400 })
  }

  const db = getDb(session.database_name)
  const { rows } = await db.query(
    `SELECT pl.id, pl.paciente_id, pl.profissional_id, pl.profissional_nome_origem,
            TO_CHAR(pl.data_consulta, 'YYYY-MM-DD') AS data_consulta, pl.tipo_consulta,
            pl.queixas, pl.hda, pl.antecedentes_familiares, pl.antecedentes_pessoais,
            pl.habitos, pl.alergias, pl.exame_fisico, pl.altura, pl.peso, pl.pressao, pl.fc,
            pl.exames, pl.ecg, pl.rx, pl.teste_esforco, pl.diagnostico, pl.medicacao,
            pl.outras_condutas, pl.resumo_historia_anterior, pl.resumo_hda,
            pl.habitos_alimentares, pl.fatos_importantes, pl.medicacoes_em_uso,
            pl.hdx_diagnostica, pl.exames_solicitados, pl.assinatura,
            pl.procedimento_cirurgico, pl.pa, pl.imc, pl.laboratorio, pl.outros,
            pl.observacoes, pl.risco, pl.nota_sem_rotulo, pl.origem_sistema, prof.nome AS profissional_nome
     FROM tab_prontuario_legado pl
     LEFT JOIN tab_pessoa prof ON prof.id = pl.profissional_id
     WHERE pl.empresa_id = $1 AND pl.paciente_id = $2
     ORDER BY pl.data_consulta DESC`,
    [session.empresa_id_ativa, Number(pacienteId)],
  )

  return NextResponse.json({ dados: rows })
}
