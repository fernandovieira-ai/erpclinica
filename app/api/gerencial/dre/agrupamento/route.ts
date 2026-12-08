import { NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/auth/session'
import { getDb } from '@/lib/db'
import { dreAgrupamentoSchema } from '@/lib/validators/dre-agrupamento.schema'

// Agrupamento de categoria (convênio) por tipo de atendimento, só pra
// exibição da Receita Bruta no DRE Gerencial — ver novos/87_dre_agrupamento_categoria.sql.
// "Teste": regra pedida pela clínica, por tipo de atendimento (não geral por convênio).

// GET /api/gerencial/dre/agrupamento?tipo_id=123
// Lista todas as categorias ativas da empresa com o grupo já configurado pra esse tipo (se houver).
export async function GET(req: NextRequest) {
  const session = await getSession(req)
  if (!session) return NextResponse.json({ erro: 'Não autenticado' }, { status: 401 })

  const tipoId = Number(req.nextUrl.searchParams.get('tipo_id'))
  if (!tipoId || tipoId <= 0) return NextResponse.json({ erro: 'Informe o tipo de atendimento' }, { status: 400 })

  const db = getDb(session.database_name)

  const { rows } = await db.query(
    `SELECT cat.id, cat.descricao, g.grupo_descricao
       FROM tab_categoria cat
       LEFT JOIN tab_dre_agrupamento_categoria g
              ON g.categoria_id = cat.id AND g.tipo_id = $2 AND g.empresa_id = cat.empresa_id
      WHERE cat.empresa_id = $1 AND cat.ativo = true
      ORDER BY cat.descricao`,
    [session.empresa_id_ativa, tipoId],
  )

  return NextResponse.json({ tipo_id: tipoId, categorias: rows })
}

// PUT /api/gerencial/dre/agrupamento
// Substitui por completo o agrupamento configurado pra um tipo de atendimento.
// Categoria com grupo_descricao vazio/nulo = volta a aparecer normal (sem agrupamento).
export async function PUT(req: NextRequest) {
  const session = await getSession(req)
  if (!session) return NextResponse.json({ erro: 'Não autenticado' }, { status: 401 })

  const body = dreAgrupamentoSchema.safeParse(await req.json())
  if (!body.success) return NextResponse.json({ erro: body.error.flatten() }, { status: 400 })

  const { tipo_id, itens } = body.data
  const empresaId = session.empresa_id_ativa
  const client = await getDb(session.database_name).connect()

  const validos = itens.filter(i => i.grupo_descricao && i.grupo_descricao.trim())

  try {
    await client.query('BEGIN')
    await client.query(
      `DELETE FROM tab_dre_agrupamento_categoria WHERE empresa_id = $1 AND tipo_id = $2`,
      [empresaId, tipo_id],
    )
    if (validos.length > 0) {
      await client.query(
        `INSERT INTO tab_dre_agrupamento_categoria (empresa_id, tipo_id, categoria_id, grupo_descricao)
         SELECT $1::int, $2::int, v.categoria_id, v.grupo_descricao
           FROM unnest($3::int[], $4::text[]) AS v(categoria_id, grupo_descricao)`,
        [empresaId, tipo_id, validos.map(i => i.categoria_id), validos.map(i => i.grupo_descricao!.trim().toUpperCase())],
      )
    }
    await client.query('COMMIT')
  } catch (err) {
    try { await client.query('ROLLBACK') } catch { /* já finalizada */ }
    const message = err instanceof Error ? err.message : String(err)
    console.error('[dre/agrupamento] erro ao salvar:', message)
    return NextResponse.json({ erro: 'Erro ao salvar agrupamento' }, { status: 500 })
  } finally {
    client.release()
  }

  return NextResponse.json({ ok: true })
}
