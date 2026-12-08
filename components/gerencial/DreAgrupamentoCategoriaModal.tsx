'use client'

import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Loader2, Save } from 'lucide-react'

interface Props {
  open:    boolean
  onClose: () => void
  onSalvo: () => void
}

interface TipoOpcao { id: number; descricao: string }
interface CategoriaLinha { id: number; descricao: string; grupo_descricao: string | null }

const labelStyle = { fontSize: 12, fontWeight: 600, display: 'block', marginBottom: 4 } as const

// Teste pedido pela clínica: agrupamento de categoria/convênio é POR TIPO DE
// ATENDIMENTO (ex.: no TCP, "UNIMED RIO VERDE" + "UNIMED EXTERNO" exibidas juntas
// como "UNIMED" na Receita Bruta do DRE; em outro tipo pode ficar separado) —
// ver novos/87_dre_agrupamento_categoria.sql. Categoria sem grupo digitado
// continua aparecendo normal (pelo próprio nome).
export default function DreAgrupamentoCategoriaModal({ open, onClose, onSalvo }: Props) {
  const [tipos, setTipos]           = useState<TipoOpcao[]>([])
  const [tipoId, setTipoId]         = useState('')
  const [linhas, setLinhas]         = useState<CategoriaLinha[]>([])
  const [carregando, setCarregando] = useState(false)
  const [salvando, setSalvando]     = useState(false)

  useEffect(() => {
    if (!open) return
    setTipoId('')
    setLinhas([])
    fetch('/api/clinica/tipos-agendamento?limit=100')
      .then(r => r.json())
      .then(t => setTipos((t.dados ?? []).map((x: { id: number; descricao: string }) => ({ id: x.id, descricao: x.descricao }))))
      .catch(() => toast.error('Erro ao carregar os tipos de atendimento'))
  }, [open])

  useEffect(() => {
    if (!tipoId) { setLinhas([]); return }
    let cancelado = false
    setCarregando(true)
    fetch(`/api/gerencial/dre/agrupamento?tipo_id=${tipoId}`)
      .then(r => r.json())
      .then(j => { if (!cancelado) setLinhas(j.categorias ?? []) })
      .catch(() => toast.error('Erro ao carregar as categorias'))
      .finally(() => { if (!cancelado) setCarregando(false) })
    return () => { cancelado = true }
  }, [tipoId])

  if (!open) return null

  function alterarGrupo(categoriaId: number, valor: string) {
    setLinhas(ls => ls.map(l => l.id === categoriaId ? { ...l, grupo_descricao: valor } : l))
  }

  async function salvar() {
    if (!tipoId) { toast.error('Selecione o tipo de atendimento'); return }
    setSalvando(true)
    try {
      const res = await fetch('/api/gerencial/dre/agrupamento', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tipo_id: Number(tipoId),
          itens: linhas.map(l => ({ categoria_id: l.id, grupo_descricao: l.grupo_descricao })),
        }),
      })
      if (!res.ok) { toast.error('Erro ao salvar o agrupamento'); return }
      toast.success('Agrupamento salvo!')
      onSalvo()
      onClose()
    } catch {
      toast.error('Erro de conexão ao salvar')
    } finally {
      setSalvando(false)
    }
  }

  return (
    <div
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}
      onClick={() => { if (!salvando) onClose() }}
    >
      <div className="card" style={{ width: 480, maxWidth: '92vw', padding: 20 }} onClick={e => e.stopPropagation()}>
        <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 4 }}>Agrupar convênios no DRE (teste)</div>
        <div style={{ fontSize: 12, color: 'var(--texto-terciario)', marginBottom: 14 }}>
          Escolha um tipo de atendimento. Por padrão a Receita Bruta do DRE não desmembra por convênio
          (tudo cai na linha geral do tipo) — só a categoria com rótulo preenchido aqui sai separada, como
          "{'<tipo>'} - {'<rótulo>'}". Categorias com o mesmo rótulo somam juntas (ex.: "UNIMED RIO VERDE" e
          "UNIMED EXTERNO" → "UNIMED"). Deixe em branco pra manter a categoria dentro da linha geral.
        </div>

        <div style={{ marginBottom: 12 }}>
          <label style={labelStyle}>Tipo de atendimento</label>
          <select className="input-field" value={tipoId} onChange={e => setTipoId(e.target.value)} style={{ width: '100%' }}>
            <option value="">Selecione...</option>
            {tipos.map(t => <option key={t.id} value={t.id}>{t.descricao}</option>)}
          </select>
        </div>

        {carregando && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '16px 0', color: 'var(--texto-terciario)', fontSize: 12.5 }}>
            <Loader2 size={14} className="spin" /> Carregando categorias...
          </div>
        )}

        {!carregando && tipoId && linhas.length === 0 && (
          <div style={{ padding: '16px 0', color: 'var(--texto-terciario)', fontSize: 12.5 }}>
            Nenhuma categoria ativa cadastrada.
          </div>
        )}

        {!carregando && linhas.length > 0 && (
          <div style={{ display: 'grid', gap: 6, marginBottom: 14, maxHeight: 320, overflowY: 'auto' }}>
            {linhas.map(l => (
              <div key={l.id} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, alignItems: 'center' }}>
                <span style={{ fontSize: 12.5 }}>{l.descricao}</span>
                <input
                  className="input-field"
                  placeholder="(sem agrupamento)"
                  value={l.grupo_descricao ?? ''}
                  onChange={e => alterarGrupo(l.id, e.target.value)}
                  style={{ width: '100%', textTransform: 'uppercase' }}
                />
              </div>
            ))}
          </div>
        )}

        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <button className="btn-ghost" onClick={onClose} disabled={salvando}>Cancelar</button>
          <button className="btn-primary" onClick={salvar} disabled={salvando || !tipoId} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {salvando ? <><Loader2 size={14} className="spin" /> Salvando...</> : <><Save size={14} /> Salvar</>}
          </button>
        </div>
      </div>
    </div>
  )
}
