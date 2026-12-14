'use client'

import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  ChevronDown, ChevronUp, Pencil, Save, X, FileText, Stethoscope, Users, User,
  Activity, AlertTriangle, ClipboardList, Scale, HeartPulse, FlaskConical, Pill, ListChecks, Mic,
  FileSignature, ExternalLink, Printer, Loader2, Paperclip, Trash2, ClipboardCheck, FileWarning,
  Maximize2,
} from 'lucide-react'
import type { AgendamentoListItem, Prontuario, ProntuarioAnexo, ReceitaMedica, ReceitaSistemaRegistro, AtestadoMedicoRegistro, ReceituarioEspecialRegistro, SolicitacaoExameRegistro, ProntuarioLegadoRegistro } from '@/types/clinica.types'
import VoaPluginView, { preconectarVoa, type Status as VoaStatus, type VoaPluginHandle } from './VoaPluginView'
import MemedPrescricao from './MemedPrescricao'
import ReceitaSistema from './ReceitaSistema'
import AtestadoMedico from './AtestadoMedico'
import ReceituarioEspecial from './ReceituarioEspecial'
import SolicitacaoExame from './SolicitacaoExame'
import { gerarHtmlReceita, type DadosPrescritor } from './receitaSistemaPrint'
import { gerarHtmlAtestado } from './atestadoPrint'
import { gerarHtmlReceituarioEspecial } from './receituarioEspecialPrint'
import { gerarHtmlSolicitacaoExame } from './solicitacaoExamePrint'

const STATUS_COLOR: Record<string, string> = {
  AGENDADO:   '#378ADD',
  CONFIRMADO: '#7E57C2',
  AGUARDANDO: '#EF9F27',
  ATENDIDO:   '#1D9E75',
  FALTOU:     '#E24B4A',
  CANCELADO:  '#888780',
}

const STATUS_LABEL: Record<string, string> = {
  AGENDADO:   'Agendado',
  CONFIRMADO: 'Confirmado',
  AGUARDANDO: 'Aguardando',
  ATENDIDO:   'Atendido',
  FALTOU:     'Faltou',
  CANCELADO:  'Cancelado',
}

const VOA_COR    = '#7C3AED'
const MEMED_COR  = '#059669'
const SISTEMA_COR = '#1E7FC3'
const ATESTADO_COR = '#0F766E'
const RECEITUARIO_COR = '#B02A37'
const SOLICITACAO_EXAME_COR = '#B45309'

const CARATER_EXAME_LABEL: Record<SolicitacaoExameRegistro['caracter'], string> = {
  ROTINA:   'Rotina',
  URGENCIA: 'Urgência',
}

const TIPO_ATESTADO_LABEL: Record<AtestadoMedicoRegistro['tipo'], string> = {
  AFASTAMENTO:    'Afastamento',
  COMPARECIMENTO: 'Comparecimento',
  PERSONALIZADO:  'Personalizado',
}

type FormState = {
  queixas:                 string
  hda:                     string
  antecedentes_familiares: string
  antecedentes_pessoais:   string
  habitos:                 string
  alergias:                string
  exame_fisico:            string
  peso:                    string
  imc:                     string
  pressao:                 string
  exames:                  string
  diagnostico:             string
  medicacao:               string
  outras_condutas:         string
}

const CAMPOS_VAZIOS: FormState = {
  queixas: '', hda: '', antecedentes_familiares: '', antecedentes_pessoais: '',
  habitos: '', alergias: '', exame_fisico: '', peso: '', imc: '', pressao: '',
  exames: '', diagnostico: '', medicacao: '', outras_condutas: '',
}

// Mapa dos títulos de seção do documento markdown que a Voa gera (botão "copiar todo o
// documento" dentro do widget) para os campos do nosso prontuário. Chaves já sem acento
// e em minúsculo — comparação é feita normalizando o título lido também.
const MAPA_SECOES_DOCUMENTO: Record<string, keyof FormState> = {
  'queixa principal':                 'queixas',
  'historia da doenca atual':         'hda',
  'historia pregressa':               'antecedentes_pessoais',
  'historia familiar':                'antecedentes_familiares',
  'historia social e habitos de vida': 'habitos',
  'alergias':                         'alergias',
  'exame fisico':                     'exame_fisico',
  'resultado de exames':              'exames',
  'exames complementares':            'exames',
  'escalas e scores cardiologicos':   'exames',
  'hipoteses diagnosticas':           'diagnostico',
  'medicacoes em uso':                'medicacao',
  'medicacoes prescritas':            'medicacao',
  'orientacoes':                      'outras_condutas',
}

function semAcento(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '')
}

// Documento gerado/copiado pela Voa vem como texto solto em markdown (títulos "## Seção:"),
// não no formato chave/valor do structuredOutputSchema — por isso precisa de um parser à parte.
function parseDocumentoVoa(texto: string): Partial<FormState> {
  const secoes: { chave: keyof FormState; linhas: string[] }[] = []
  let atual: { chave: keyof FormState; linhas: string[] } | null = null

  for (const linha of texto.split(/\r?\n/)) {
    const titulo = linha.match(/^#{1,3}\s*(.+?):?\s*$/)
    if (titulo) {
      const chave = MAPA_SECOES_DOCUMENTO[semAcento(titulo[1].trim().toLowerCase())]
      atual = chave ? { chave, linhas: [] } : null
      if (atual) secoes.push(atual)
      continue
    }
    if (atual && linha.trim()) atual.linhas.push(linha.trim())
  }

  const resultado: Partial<FormState> = {}
  for (const { chave, linhas } of secoes) {
    const bloco = linhas.join('\n').trim()
    if (!bloco) continue
    resultado[chave] = resultado[chave] ? `${resultado[chave]}\n${bloco}` : bloco
  }

  // Pressão não tem seção própria no documento — tenta achar "170x100 mmHg" direto no
  // texto, ou monta a partir de "PA Sistólica"/"PA Diastólica" (seção Sinais Vitais).
  const direto = texto.match(/(\d{2,3})\s*[xX]\s*(\d{2,3})\s*mm[hH]g/)
  if (direto) {
    resultado.pressao = `${direto[1]}x${direto[2]}mmHg`
  } else {
    const sist  = texto.match(/PA\s*Sist[oó]lica:?\s*(\d{2,3})/i)
    const diast = texto.match(/PA\s*Diast[oó]lica:?\s*(\d{2,3})/i)
    if (sist && diast) resultado.pressao = `${sist[1]}x${diast[1]}mmHg`
  }

  return resultado
}

function prontuarioParaForm(p?: Prontuario): FormState {
  if (!p) return { ...CAMPOS_VAZIOS }
  return {
    queixas:                 p.queixas ?? '',
    hda:                     p.hda ?? '',
    antecedentes_familiares: p.antecedentes_familiares ?? '',
    antecedentes_pessoais:   p.antecedentes_pessoais ?? '',
    habitos:                 p.habitos ?? '',
    alergias:                p.alergias ?? '',
    exame_fisico:            p.exame_fisico ?? '',
    peso:                    p.peso != null ? String(p.peso) : '',
    imc:                     p.imc != null ? String(p.imc) : '',
    pressao:                 p.pressao ?? '',
    exames:                  p.exames ?? '',
    diagnostico:             p.diagnostico ?? '',
    medicacao:               p.medicacao ?? '',
    outras_condutas:         p.outras_condutas ?? '',
  }
}

function Campo({ icone: Icone, label, valor, destaque }: {
  icone: React.ElementType; label: string; valor: string | null; destaque?: boolean
}) {
  if (!valor) return null
  return (
    <div style={{
      display: 'flex', gap: 8, padding: '8px 10px',
      backgroundColor: destaque ? 'var(--cor-primaria-light)' : 'var(--bg-input)',
      borderRadius: 5, border: destaque ? '1px solid var(--cor-primaria)' : '1px solid transparent',
    }}>
      <Icone size={14} style={{ color: destaque ? 'var(--cor-primaria)' : 'var(--texto-terciario)', flexShrink: 0, marginTop: 1 }} />
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em',
          color: destaque ? 'var(--cor-primaria)' : 'var(--texto-terciario)', marginBottom: 2 }}>
          {label}
        </div>
        <div style={{ fontSize: 12.5, color: 'var(--texto-principal)', whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>
          {valor}
        </div>
      </div>
    </div>
  )
}

function CampoEdit({ label, value, onChange, area = true, placeholder }: {
  label: string; value: string; onChange: (v: string) => void; area?: boolean; placeholder?: string
}) {
  const [expandido, setExpandido] = useState(false)
  const [draft, setDraft] = useState(value)

  const abrirExpandido = useCallback(() => {
    setDraft(value)
    setExpandido(true)
  }, [value])

  const salvarExpandido = useCallback(() => {
    onChange(draft)
    setExpandido(false)
  }, [draft, onChange])

  useEffect(() => {
    if (!expandido) return
    const fn = (e: KeyboardEvent) => { if (e.key === 'Escape') setExpandido(false) }
    window.addEventListener('keydown', fn)
    return () => window.removeEventListener('keydown', fn)
  }, [expandido])

  return (
    <>
      <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
        <span style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em',
          color: 'var(--texto-terciario)',
        }}>
          {label}
          {area && (
            <button
              type="button"
              onClick={abrirExpandido}
              title={`Expandir "${label}" em tela maior`}
              style={{
                display: 'flex', alignItems: 'center', gap: 3, padding: '2px 6px',
                fontSize: 9.5, fontWeight: 600, textTransform: 'none', letterSpacing: 0,
                background: 'none', border: '1px solid var(--borda-media)', borderRadius: 4,
                cursor: 'pointer', color: 'var(--texto-terciario)',
              }}
            >
              <Maximize2 size={10} /> Expandir
            </button>
          )}
        </span>
        {area ? (
          <textarea
            value={value}
            onChange={e => onChange(e.target.value)}
            placeholder={placeholder}
            rows={2}
            style={{
              width: '100%', resize: 'vertical', padding: '6px 8px', fontSize: 12.5,
              border: '1px solid var(--borda-media)', borderRadius: 4, fontFamily: 'inherit',
              backgroundColor: 'var(--bg-card)', color: 'var(--texto-principal)',
            }}
          />
        ) : (
          <input
            value={value}
            onChange={e => onChange(e.target.value)}
            placeholder={placeholder}
            style={{
              width: '100%', padding: '6px 8px', fontSize: 12.5,
              border: '1px solid var(--borda-media)', borderRadius: 4,
              backgroundColor: 'var(--bg-card)', color: 'var(--texto-principal)',
            }}
          />
        )}
      </label>

      {expandido && (
        <div style={{
          position: 'fixed', inset: 0, zIndex: 200, background: 'rgba(0,0,0,0.5)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
        }}>
          <div style={{
            background: 'var(--bg-card)', borderRadius: 8, width: '100%', maxWidth: 880, height: '85vh',
            display: 'flex', flexDirection: 'column', overflow: 'hidden',
            boxShadow: '0 8px 32px rgba(0,0,0,0.25)', border: '1px solid var(--borda-media)',
          }}>
            <div style={{
              padding: '10px 16px', background: 'var(--cor-primaria)', flexShrink: 0,
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#fff', fontSize: 14, fontWeight: 600 }}>
                <Maximize2 size={15} /> {label}
              </div>
              <button
                type="button"
                onClick={() => setExpandido(false)}
                style={{ background: 'rgba(255,255,255,0.2)', border: 'none', borderRadius: 4, width: 26, height: 26, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: '#fff' }}
              >
                <X size={14} />
              </button>
            </div>
            <textarea
              autoFocus
              value={draft}
              onChange={e => setDraft(e.target.value)}
              placeholder={placeholder}
              style={{
                flex: 1, width: '100%', resize: 'none', padding: 16, fontSize: 14.5, lineHeight: 1.6,
                border: 'none', outline: 'none', fontFamily: 'inherit',
                backgroundColor: 'var(--bg-card)', color: 'var(--texto-principal)',
              }}
            />
            <div style={{
              display: 'flex', justifyContent: 'flex-end', gap: 8, padding: '10px 16px',
              borderTop: '1px solid var(--borda-suave)', flexShrink: 0,
            }}>
              <button
                type="button"
                onClick={() => setExpandido(false)}
                style={{
                  padding: '7px 14px', fontSize: 12.5,
                  background: 'none', border: '1px solid var(--borda-media)', borderRadius: 5,
                  cursor: 'pointer', color: 'var(--texto-secundario)',
                }}
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={salvarExpandido}
                style={{
                  display: 'flex', alignItems: 'center', gap: 5,
                  padding: '7px 16px', fontSize: 12.5, fontWeight: 600,
                  backgroundColor: 'var(--cor-primaria)', color: '#fff',
                  border: 'none', borderRadius: 5, cursor: 'pointer',
                }}
              >
                <Save size={13} /> Aplicar
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

interface Props {
  pacienteId:       number
  // Agendamento em atendimento no momento (ex: aberto pela sala de espera), ainda não
  // necessariamente ATENDIDO — fixado na timeline mesmo sem histórico prévio, pra permitir
  // preencher prontuário/emitir receita da consulta em andamento.
  agendamentoAtual?: AgendamentoListItem | null
  // Abre direto no modo de edição do prontuário do agendamentoAtual (equivalente a já ter
  // clicado em "Preencher prontuário"), pulando a lista/timeline — usado pelo fluxo de
  // "Atendimento" da sala de espera, que já leva direto pra essa tela.
  autoEditarAtual?: boolean
}

export interface HistoricoClinicoHandle {
  // Salva o prontuário que estiver em edição no momento (se houver). Usado pelo modal pai
  // antes de finalizar o atendimento, pra não perder o que foi digitado na tela sem um
  // clique explícito em "Salvar".
  salvarPendente: () => Promise<void>
}

const HistoricoClinico = forwardRef<HistoricoClinicoHandle, Props>(function HistoricoClinico({ pacienteId, agendamentoAtual = null, autoEditarAtual = false }, ref) {
  const [consultas,   setConsultas]   = useState<AgendamentoListItem[]>([])
  const [prontuarios, setProntuarios] = useState<Record<number, Prontuario>>({})
  const [legados,     setLegados]     = useState<ProntuarioLegadoRegistro[]>([])
  const [legadoAbertoId, setLegadoAbertoId] = useState<number | null>(null)
  const [receitas,    setReceitas]    = useState<Record<number, ReceitaMedica[]>>({})
  const [receitasSistema, setReceitasSistema] = useState<Record<number, ReceitaSistemaRegistro[]>>({})
  const [reimprimindoId, setReimprimindoId] = useState<number | null>(null)
  const [loading,     setLoading]     = useState(true)
  const [abertoId,    setAbertoId]    = useState<number | null>(agendamentoAtual?.id ?? null)
  const [editandoId,  setEditandoId]  = useState<number | null>(null)
  const [form,        setForm]        = useState<FormState>(CAMPOS_VAZIOS)
  const [salvando,    setSalvando]    = useState(false)
  const [voaAtivoId,   setVoaAtivoId]   = useState<number | null>(null)
  const [voaMontadoId, setVoaMontadoId] = useState<number | null>(null)
  // Espelha o status da instância montada da Voa — só pra saber se há algo "vivo"
  // a perder antes de desmontar sem avisar (troca de consulta, fechar, etc.).
  const [voaGravando, setVoaGravando] = useState(false)
  // Consulta em que o painel "Contexto do atendimento" está aberto, antes de iniciar a
  // Voa de fato - só aparece na primeira vez (Retomar Voa não passa por aqui de novo).
  const [preparandoVoaId, setPreparandoVoaId] = useState<number | null>(null)
  const [contextoVoa, setContextoVoa] = useState<Record<number, string>>({})
  const [buscandoHistoricoVoaId, setBuscandoHistoricoVoaId] = useState<number | null>(null)
  const [receitaAtivaId, setReceitaAtivaId] = useState<number | null>(null)
  const [receitaSistemaId, setReceitaSistemaId] = useState<number | null>(null)
  const [atestadoId, setAtestadoId] = useState<number | null>(null)
  const [atestados, setAtestados] = useState<Record<number, AtestadoMedicoRegistro[]>>({})
  const [reimprimindoAtestadoId, setReimprimindoAtestadoId] = useState<number | null>(null)
  const [receituarioId, setReceituarioId] = useState<number | null>(null)
  const [receituarios, setReceituarios] = useState<Record<number, ReceituarioEspecialRegistro[]>>({})
  const [reimprimindoReceituarioId, setReimprimindoReceituarioId] = useState<number | null>(null)
  const [solicitacaoExameId, setSolicitacaoExameId] = useState<number | null>(null)
  const [solicitacoesExame, setSolicitacoesExame] = useState<Record<number, SolicitacaoExameRegistro[]>>({})
  const [reimprimindoSolicitacaoExameId, setReimprimindoSolicitacaoExameId] = useState<number | null>(null)
  const [anexos, setAnexos] = useState<Record<number, ProntuarioAnexo[]>>({})
  const [enviandoAnexoId, setEnviandoAnexoId] = useState<number | null>(null)
  const [anexoAlvoId, setAnexoAlvoId] = useState<number | null>(null)
  const inputAnexoRef = useRef<HTMLInputElement>(null)
  const voaRef = useRef<VoaPluginHandle>(null)
  // Prontuário e receita são dados clínicos sensíveis — só admin (perfil dos médicos
  // neste projeto) pode ver/editar; financeiro/operador não. A API já bloqueia com 403,
  // isso aqui só evita mostrar botões que vão falhar. Começa false (esconde) até
  // confirmar o perfil, pra não dar flash de conteúdo restrito.
  const [souAdmin, setSouAdmin] = useState(false)
  useEffect(() => {
    fetch('/api/auth/me').then(r => r.json()).then(d => setSouAdmin(d.perfil === 'admin')).catch(() => {})
  }, [])

  // Cada endpoint é buscado independentemente — uma falha isolada (ex: 500 sem
  // corpo por permissão faltando numa tabela nova) não pode zerar o resto do
  // histórico que carregou normalmente (já aconteceu: anexos derrubava tudo).
  const buscar = useCallback(async (url: string) => {
    try {
      const res = await fetch(url)
      if (!res.ok) return { dados: [] }
      return await res.json()
    } catch {
      return { dados: [] }
    }
  }, [])

  const carregar = useCallback(async () => {
    setLoading(true)
    try {
      // Estágio 1 — só o essencial pra montar a timeline e liberar o form de edição
      // (autoEditarAtual espera !loading pra abrir). Receitas, receitas do sistema,
      // atestados, receituários e anexos só aparecem quando um card é expandido —
      // não precisam travar o "Carregando histórico..." (eram 7 fetches num Promise.all
      // só, e o mais lento segurava a tela inteira).
      const [dataAg, dataPr, dataLeg] = await Promise.all([
        // Sem filtro de status: a aba precisa mostrar TODO o histórico do paciente (agendado,
        // confirmado, aguardando, faltou, cancelado — não só atendido), senão consultas que
        // ainda vão acontecer ou que foram canceladas somem da timeline sem explicação.
        buscar(`/api/clinica/agendamentos?${new URLSearchParams({ paciente_id: String(pacienteId), order: 'desc', limit: '500', incluir_avulso: 'true' })}`),
        buscar(`/api/clinica/prontuarios?${new URLSearchParams({ paciente_id: String(pacienteId) })}`),
        buscar(`/api/clinica/prontuario-legado?${new URLSearchParams({ paciente_id: String(pacienteId) })}`),
      ])
      const lista: AgendamentoListItem[] = [...(dataAg.dados ?? [])]
      if (agendamentoAtual && !lista.some(a => a.id === agendamentoAtual.id)) lista.push(agendamentoAtual)
      lista.sort((a, b) => +new Date(b.data_hora_inicio) - +new Date(a.data_hora_inicio))
      const mapa: Record<number, Prontuario> = {}
      for (const p of (dataPr.dados ?? []) as Prontuario[]) mapa[p.agendamento_id] = p
      setConsultas(lista)
      setProntuarios(mapa)
      setLegados((dataLeg.dados ?? []) as ProntuarioLegadoRegistro[])
    } finally {
      setLoading(false)
    }

    // Estágio 2 — o resto do histórico (documentos emitidos), em segundo plano, sem
    // bloquear a tela nem reativar o spinner de "Carregando histórico...".
    const [dataRe, dataRs, dataAn, dataAt, dataRce, dataSe] = await Promise.all([
      buscar(`/api/clinica/receitas?${new URLSearchParams({ paciente_id: String(pacienteId) })}`),
      buscar(`/api/clinica/receitas-sistema?${new URLSearchParams({ paciente_id: String(pacienteId) })}`),
      buscar(`/api/clinica/prontuarios/anexos?${new URLSearchParams({ paciente_id: String(pacienteId) })}`),
      buscar(`/api/clinica/atestados?${new URLSearchParams({ paciente_id: String(pacienteId) })}`),
      buscar(`/api/clinica/receituarios-especiais?${new URLSearchParams({ paciente_id: String(pacienteId) })}`),
      buscar(`/api/clinica/solicitacoes-exame?${new URLSearchParams({ paciente_id: String(pacienteId) })}`),
    ])
    const mapaReceitas: Record<number, ReceitaMedica[]> = {}
    for (const r of (dataRe.dados ?? []) as ReceitaMedica[]) {
      (mapaReceitas[r.agendamento_id] ??= []).push(r)
    }
    const mapaReceitasSistema: Record<number, ReceitaSistemaRegistro[]> = {}
    for (const r of (dataRs.dados ?? []) as ReceitaSistemaRegistro[]) {
      (mapaReceitasSistema[r.agendamento_id] ??= []).push(r)
    }
    const mapaAnexos: Record<number, ProntuarioAnexo[]> = {}
    for (const a of (dataAn.dados ?? []) as ProntuarioAnexo[]) {
      (mapaAnexos[a.agendamento_id] ??= []).push(a)
    }
    const mapaAtestados: Record<number, AtestadoMedicoRegistro[]> = {}
    for (const a of (dataAt.dados ?? []) as AtestadoMedicoRegistro[]) {
      (mapaAtestados[a.agendamento_id] ??= []).push(a)
    }
    const mapaReceituarios: Record<number, ReceituarioEspecialRegistro[]> = {}
    for (const r of (dataRce.dados ?? []) as ReceituarioEspecialRegistro[]) {
      (mapaReceituarios[r.agendamento_id] ??= []).push(r)
    }
    const mapaSolicitacoesExame: Record<number, SolicitacaoExameRegistro[]> = {}
    for (const s of (dataSe.dados ?? []) as SolicitacaoExameRegistro[]) {
      (mapaSolicitacoesExame[s.agendamento_id] ??= []).push(s)
    }
    setReceitas(mapaReceitas)
    setReceitasSistema(mapaReceitasSistema)
    setAnexos(mapaAnexos)
    setAtestados(mapaAtestados)
    setReceituarios(mapaReceituarios)
    setSolicitacoesExame(mapaSolicitacoesExame)
  }, [pacienteId, agendamentoAtual, buscar])

  useEffect(() => { carregar() }, [carregar])

  // Timeline unificada: agendamentos reais + histórico importado de sistema legado
  // (sem agendamento_id — ver tab_prontuario_legado), ordenados juntos por data.
  type ItemTimeline =
    | { tipo: 'agendamento'; data: Date; ag: AgendamentoListItem }
    | { tipo: 'legado'; data: Date; legado: ProntuarioLegadoRegistro }
  const itensTimeline = useMemo<ItemTimeline[]>(() => {
    const itens: ItemTimeline[] = [
      ...consultas.map((ag): ItemTimeline => ({ tipo: 'agendamento', data: new Date(ag.data_hora_inicio), ag })),
      ...legados.map((legado): ItemTimeline => ({ tipo: 'legado', data: new Date(legado.data_consulta), legado })),
    ]
    itens.sort((a, b) => +b.data - +a.data)
    return itens
  }, [consultas, legados])

  // Aquece a conexão com a Voa assim que a tela de histórico/atendimento abre, não só
  // quando clica em "Gravar com Voa" - ganha o tempo do handshake DNS/TLS de graça.
  useEffect(() => { preconectarVoa() }, [])

  function iniciarEdicao(ag: AgendamentoListItem) {
    // Se havia uma sessão da Voa montada em OUTRA consulta, encerra de vez —
    // senão ela continua escutando em background e pode aplicar dados extraídos
    // dela dentro do form desta consulta (mistura de consulta).
    if (voaMontadoId !== null && voaMontadoId !== ag.id) {
      if (voaGravando && !confirm('Há uma gravação da Voa em andamento em outra consulta. Se ainda não copiou o documento gerado, você vai perder o conteúdo ao trocar de consulta agora. Continuar?')) return
      setVoaMontadoId(null)
      setVoaGravando(false)
    }
    setForm(prontuarioParaForm(prontuarios[ag.id]))
    setEditandoId(ag.id)
    setAbertoId(ag.id)
    setVoaAtivoId(null)
    setReceitaAtivaId(null)
  }

  function cancelarEdicao() {
    setEditandoId(null)
    setVoaAtivoId(null)
  }

  // Dispara uma única vez, assim que o histórico terminar de carregar (precisa do
  // prontuário já buscado pra não abrir o form em branco por cima de dados existentes).
  // Usa ref em vez de checar editandoId pra não reabrir sozinho depois que o usuário
  // clicar em "Cancelar" na edição.
  const autoEditouRef = useRef(false)
  useEffect(() => {
    if (!autoEditarAtual || autoEditouRef.current || loading || !agendamentoAtual || !souAdmin) return
    autoEditouRef.current = true
    iniciarEdicao(agendamentoAtual)
  }, [autoEditarAtual, loading, agendamentoAtual, souAdmin])

  // Encerra de vez a gravação da Voa (desmonta o SDK) — diferente de só ocultar o
  // painel: usado quando o usuário clica em "Encerrar gravação" ou troca de consulta.
  function encerrarVoa() {
    setVoaMontadoId(null)
    setVoaAtivoId(null)
    setVoaGravando(false)
  }

  function abrirVoa(agId: number) {
    // Se era um agendamento diferente que estava montado, desmonta primeiro
    // (React processa o setVoaMontadoId→null num render, depois o novo agId no próximo)
    if (voaMontadoId !== null && voaMontadoId !== agId) {
      setVoaMontadoId(null)
      setVoaAtivoId(null)
      setTimeout(() => {
        setVoaMontadoId(agId)
        setVoaAtivoId(agId)
      }, 50) // aguarda React desmontar o anterior antes de montar o novo
    } else {
      setVoaMontadoId(agId)
      setVoaAtivoId(agId)
    }
  }

  // "Gravar com Voa" (primeira vez) passa pelo painel de contexto antes de montar o SDK
  // de fato; "Retomar Voa" (já montado antes) pula direto — o contexto já foi mandado
  // pra Voa na primeira chamada, não faz sentido pedir de novo.
  function iniciarPreparoVoa(agId: number) {
    if (voaMontadoId === agId) { abrirVoa(agId); return }
    setPreparandoVoaId(agId)
  }

  async function buscarHistoricoVoa(agId: number) {
    setBuscandoHistoricoVoaId(agId)
    try {
      const res = await fetch(`/api/voa/contexto?${new URLSearchParams({ paciente_id: String(pacienteId), agendamento_id: String(agId) })}`)
      const data = await res.json()
      if (!res.ok) { toast.error('Erro ao buscar histórico do paciente'); return }
      if (!data.contexto) { toast.info('Nenhum histórico anterior encontrado para este paciente'); return }
      setContextoVoa(prev => ({ ...prev, [agId]: data.contexto }))
    } catch {
      toast.error('Erro ao buscar histórico do paciente')
    } finally {
      setBuscandoHistoricoVoaId(null)
    }
  }

  function aplicarDadosVoa(dados: Record<string, string>) {
    setForm(f => {
      const atualizado = { ...f }
      for (const chave of Object.keys(CAMPOS_VAZIOS) as (keyof FormState)[]) {
        if (dados[chave]) atualizado[chave] = dados[chave]
      }
      return atualizado
    })
    toast.success('Campos preenchidos pela Voa — revise antes de salvar')
  }

  // Documento completo gerado/copiado dentro do próprio widget da Voa (formato markdown,
  // diferente do structuredOutputSchema) — reaproveita o mesmo merge de aplicarDadosVoa.
  function aplicarDocumentoVoa(texto: string) {
    const dados = parseDocumentoVoa(texto)
    if (Object.keys(dados).length === 0) {
      toast.error('Não consegui reconhecer as seções do documento da Voa — copie e cole manualmente')
      return
    }
    aplicarDadosVoa(dados)
  }

  // Rastreabilidade: guarda o uuid que a própria Voa gera pra consulta, vinculado ao
  // agendamento local — não é crítico pro fluxo de gravação, por isso falha é silenciosa.
  async function salvarVoaAtendimentoId(agendamentoId: number, voaAtendimentoId: string, tipo: string) {
    try {
      await fetch('/api/voa/atendimento', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agendamento_id: agendamentoId, voa_atendimento_id: voaAtendimentoId, voa_atendimento_tipo: tipo }),
      })
    } catch {
      // silencioso — auditoria, não bloqueia o fluxo principal
    }
  }

  // Anexa o arquivo no nosso sistema (fica salvo no banco/volume) e, se a Voa estiver
  // com sessão ativa nessa consulta, também empurra o mesmo arquivo pro pipeline dela.
  async function anexarArquivo(ag: AgendamentoListItem, file: File) {
    setEnviandoAnexoId(ag.id)
    try {
      const formData = new FormData()
      formData.append('agendamento_id', String(ag.id))
      formData.append('file', file)
      const res = await fetch('/api/clinica/prontuarios/anexos', { method: 'POST', body: formData })
      const salvo = await res.json()
      if (!res.ok) { toast.error(salvo.erro || 'Erro ao anexar arquivo'); return }

      setAnexos(prev => ({ ...prev, [ag.id]: [salvo, ...(prev[ag.id] ?? [])] }))

      const enviadoTambemNaVoa = voaMontadoId === ag.id && (voaRef.current?.uploadFiles([file]) ?? false)
      toast.success(enviadoTambemNaVoa ? 'Arquivo anexado e enviado também para a Voa' : 'Arquivo anexado à consulta')
    } catch {
      toast.error('Erro ao anexar arquivo')
    } finally {
      setEnviandoAnexoId(null)
    }
  }

  function abrirSeletorAnexo(agId: number) {
    setAnexoAlvoId(agId)
    inputAnexoRef.current?.click()
  }

  function handleArquivoSelecionado(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = '' // permite selecionar o mesmo arquivo de novo depois
    const ag = consultas.find(a => a.id === anexoAlvoId)
    if (file && ag) anexarArquivo(ag, file)
  }

  async function removerAnexo(ag: AgendamentoListItem, anexo: ProntuarioAnexo) {
    if (!confirm(`Remover o anexo "${anexo.nome_arquivo}"?`)) return
    try {
      const res = await fetch(`/api/clinica/prontuarios/anexos/${anexo.id}`, { method: 'DELETE' })
      if (!res.ok) { toast.error('Erro ao remover anexo'); return }
      setAnexos(prev => ({ ...prev, [ag.id]: (prev[ag.id] ?? []).filter(a => a.id !== anexo.id) }))
    } catch {
      toast.error('Erro ao remover anexo')
    }
  }

  async function salvar(ag: AgendamentoListItem) {
    setSalvando(true)
    try {
      const payload = {
        agendamento_id:  ag.id,
        paciente_id:     pacienteId,
        profissional_id: ag.profissional_id,
        ...form,
        peso: form.peso === '' ? null : Number(form.peso),
        imc:  form.imc === ''  ? null : Number(form.imc),
      }
      const res = await fetch('/api/clinica/prontuarios', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!res.ok) { toast.error('Erro ao salvar prontuário'); return }
      const salvo: Prontuario = await res.json()
      setProntuarios(prev => ({ ...prev, [ag.id]: salvo }))
      setEditandoId(null)
      toast.success('Prontuário salvo!')
    } finally {
      setSalvando(false)
    }
  }

  useImperativeHandle(ref, () => ({
    salvarPendente: async () => {
      if (editandoId === null) return
      const ag = consultas.find(c => c.id === editandoId) ?? (agendamentoAtual?.id === editandoId ? agendamentoAtual : null)
      if (ag) await salvar(ag)
    },
    // form entra na dependência pra garantir que o closure de `salvar` usado aqui sempre
    // reflita o que está digitado agora — sem isso, o handle memoizado poderia chamar uma
    // versão antiga de `salvar` presa a um valor de `form` de vários keystrokes atrás.
  }), [editandoId, consultas, agendamentoAtual, form])

  async function reimprimirReceitaSistema(reg: ReceitaSistemaRegistro, ag: AgendamentoListItem) {
    setReimprimindoId(reg.id)
    // Abre a janela ANTES do await - depois de um await, o navegador não reconhece mais
    // a chamada como resposta direta ao clique do usuário e pode bloquear/atrasar o
    // window.open (sentido como popup "trava" alguns segundos até o usuário destravar,
    // ou só atrasa mesmo). Abrindo síncrono, a janela aparece na hora (em branco) e só
    // preenche o conteúdo quando os dados chegarem.
    const win = window.open('', '_blank', 'width=820,height=1050')
    try {
      const res = await fetch(`/api/clinica/receitas-sistema?dados=true&agendamento_id=${reg.agendamento_id}`)
      const d = await res.json()
      const dados: DadosPrescritor | null = d.dados ?? null
      const itens = reg.itens.map(it => ({
        nome:         it.medicamento_nome,
        apresentacao: it.apresentacao,
        posologia:    it.posologia,
        duracao:      it.duracao,
        quantidade:   it.quantidade,
      }))
      const html = gerarHtmlReceita(itens, reg.observacoes, dados, ag.paciente_nome, ag.profissional_nome)
      if (win) { win.document.write(html); win.document.close() }
    } catch {
      win?.close()
      toast.error('Erro ao gerar receita para impressão')
    } finally {
      setReimprimindoId(null)
    }
  }

  async function reimprimirAtestado(reg: AtestadoMedicoRegistro, ag: AgendamentoListItem) {
    setReimprimindoAtestadoId(reg.id)
    // Ver comentário em reimprimirReceitaSistema — janela abre antes do await de propósito.
    const win = window.open('', '_blank', 'width=820,height=1050')
    try {
      const res = await fetch(`/api/clinica/receitas-sistema?dados=true&agendamento_id=${reg.agendamento_id}`)
      const d = await res.json()
      const dados: DadosPrescritor | null = d.dados ?? null
      const html = gerarHtmlAtestado(reg.texto, reg.cid, reg.data_inicio, dados, ag.paciente_nome, ag.profissional_nome)
      if (win) { win.document.write(html); win.document.close() }
    } catch {
      win?.close()
      toast.error('Erro ao gerar atestado para impressão')
    } finally {
      setReimprimindoAtestadoId(null)
    }
  }

  async function reimprimirReceituario(reg: ReceituarioEspecialRegistro, ag: AgendamentoListItem) {
    setReimprimindoReceituarioId(reg.id)
    // Ver comentário em reimprimirReceitaSistema — janela abre antes do await de propósito.
    const win = window.open('', '_blank', 'width=820,height=1050')
    try {
      const res = await fetch(`/api/clinica/receitas-sistema?dados=true&agendamento_id=${reg.agendamento_id}`)
      const d = await res.json()
      const dados: DadosPrescritor | null = d.dados ?? null
      const html = gerarHtmlReceituarioEspecial(reg.prescricao, reg.paciente_endereco, dados, ag.paciente_nome, ag.profissional_nome)
      if (win) { win.document.write(html); win.document.close() }
    } catch {
      win?.close()
      toast.error('Erro ao gerar receituário para impressão')
    } finally {
      setReimprimindoReceituarioId(null)
    }
  }

  async function reimprimirSolicitacaoExame(reg: SolicitacaoExameRegistro, ag: AgendamentoListItem) {
    setReimprimindoSolicitacaoExameId(reg.id)
    // Ver comentário em reimprimirReceitaSistema — janela abre antes do await de propósito.
    const win = window.open('', '_blank', 'width=820,height=1050')
    try {
      const res = await fetch(`/api/clinica/receitas-sistema?dados=true&agendamento_id=${reg.agendamento_id}`)
      if (!res.ok) throw new Error('Falha')
      const d = await res.json()
      const dados: DadosPrescritor | null = d.dados ?? null
      const html = gerarHtmlSolicitacaoExame(reg.caracter, reg.indicacao_clinica, reg.exames, dados, ag.paciente_nome, ag.profissional_nome)
      if (win) { win.document.write(html); win.document.close() }
    } catch {
      win?.close()
      toast.error('Erro ao gerar solicitação de exame para impressão')
    } finally {
      setReimprimindoSolicitacaoExameId(null)
    }
  }

  if (loading) {
    return <div style={{ fontSize: 12, color: 'var(--texto-terciario)', padding: 12 }}>Carregando histórico...</div>
  }

  if (itensTimeline.length === 0) {
    return (
      <div style={{ padding: '24px 4px', textAlign: 'center', fontSize: 12, color: 'var(--texto-secundario)' }}>
        Nenhum agendamento ou histórico encontrado para este paciente.
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 0, position: 'relative' }}>
      <input
        ref={inputAnexoRef}
        type="file"
        style={{ display: 'none' }}
        onChange={handleArquivoSelecionado}
        accept=".pdf,.jpg,.jpeg,.png,.webp"
      />
      {itensTimeline.map((item, idx) => {
        const ultimo = idx === itensTimeline.length - 1

        if (item.tipo === 'legado') {
          return (
            <CardHistoricoLegado
              key={`legado-${item.legado.id}`}
              registro={item.legado}
              ultimo={ultimo}
              aberto={legadoAbertoId === item.legado.id}
              onToggle={() => setLegadoAbertoId(legadoAbertoId === item.legado.id ? null : item.legado.id)}
              souAdmin={souAdmin}
            />
          )
        }

        const ag          = item.ag
        const prontuario = prontuarios[ag.id]
        const aberto      = abertoId === ag.id
        const editando    = editandoId === ag.id
        const dt          = new Date(ag.data_hora_inicio)
        const cor         = STATUS_COLOR[ag.status] ?? '#888780'
        const resumo       = prontuario?.diagnostico || prontuario?.queixas

        // Acoes de documentos (receita, receita sistema, atestado, receituario, anexo)
        // + paineis e listas de emitidos. Renderado tanto na visualizacao do prontuario
        // quanto na tela de preenchimento, pra nao precisar sair da edicao pra emitir algo.
        // Funcao (nao valor) pra so construir a arvore quando o card esta aberto.
        const blocoDocumentos = () => (
          <>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
              {souAdmin && (
                <>
                  <button
                    type="button"
                    onClick={() => setReceitaAtivaId(receitaAtivaId === ag.id ? null : ag.id)}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 4,
                      padding: '5px 10px', fontSize: 11.5, fontWeight: 600,
                      background: 'none', border: `1px solid ${MEMED_COR}`, borderRadius: 4,
                      cursor: 'pointer', color: MEMED_COR,
                    }}
                  >
                    <FileSignature size={12} /> Emitir Receita
                  </button>

                  <button
                    type="button"
                    onClick={() => setReceitaSistemaId(ag.id)}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 4,
                      padding: '5px 10px', fontSize: 11.5, fontWeight: 600,
                      background: 'none', border: '1px solid #1E7FC3', borderRadius: 4,
                      cursor: 'pointer', color: '#1E7FC3',
                    }}
                  >
                    <FileText size={12} /> Emitir Receita Sistema
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={() => setAtestadoId(ag.id)}
                style={{
                  display: 'flex', alignItems: 'center', gap: 4,
                  padding: '5px 10px', fontSize: 11.5, fontWeight: 600,
                  background: 'none', border: `1px solid ${ATESTADO_COR}`, borderRadius: 4,
                  cursor: 'pointer', color: ATESTADO_COR,
                }}
              >
                <ClipboardCheck size={12} /> Criar Atestado
              </button>

              {souAdmin && (
                <button
                  type="button"
                  onClick={() => setReceituarioId(ag.id)}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 4,
                    padding: '5px 10px', fontSize: 11.5, fontWeight: 600,
                    background: 'none', border: `1px solid ${RECEITUARIO_COR}`, borderRadius: 4,
                    cursor: 'pointer', color: RECEITUARIO_COR,
                  }}
                >
                  <FileWarning size={12} /> Receituário Especial
                </button>
              )}

              <button
                type="button"
                onClick={() => setSolicitacaoExameId(ag.id)}
                style={{
                  display: 'flex', alignItems: 'center', gap: 4,
                  padding: '5px 10px', fontSize: 11.5, fontWeight: 600,
                  background: 'none', border: `1px solid ${SOLICITACAO_EXAME_COR}`, borderRadius: 4,
                  cursor: 'pointer', color: SOLICITACAO_EXAME_COR,
                }}
              >
                <FlaskConical size={12} /> Solicitar Exame
              </button>

              <button
                type="button"
                onClick={() => abrirSeletorAnexo(ag.id)}
                disabled={enviandoAnexoId === ag.id}
                style={{
                  display: 'flex', alignItems: 'center', gap: 4,
                  padding: '5px 10px', fontSize: 11.5, fontWeight: 600,
                  backgroundColor: 'var(--cor-sucesso-bg)', border: '1px solid var(--cor-sucesso)', borderRadius: 4,
                  cursor: enviandoAnexoId === ag.id ? 'not-allowed' : 'pointer',
                  color: 'var(--cor-sucesso)', opacity: enviandoAnexoId === ag.id ? 0.6 : 1,
                }}
              >
                {enviandoAnexoId === ag.id ? <Loader2 size={12} /> : <Paperclip size={12} />}
                Anexar exame{voaMontadoId === ag.id && voaAtivoId === ag.id ? ' (envia também pra Voa)' : ''}
              </button>
            </div>

            {!!anexos[ag.id]?.length && (
              <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--texto-terciario)' }}>
                  Anexos
                </div>
                {anexos[ag.id].map(anexo => (
                  <div key={anexo.id} style={{
                    display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px',
                    backgroundColor: 'var(--bg-input)', borderRadius: 5, fontSize: 12,
                  }}>
                    <Paperclip size={13} style={{ color: 'var(--texto-terciario)', flexShrink: 0 }} />
                    <a
                      href={`/api/clinica/prontuarios/anexos/${anexo.id}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--cor-primaria)', fontWeight: 600 }}
                    >
                      {anexo.nome_arquivo}
                    </a>
                    {anexo.tamanho_bytes != null && (
                      <span style={{ color: 'var(--texto-terciario)', fontSize: 11, whiteSpace: 'nowrap' }}>
                        {(anexo.tamanho_bytes / 1024).toFixed(0)} KB
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => removerAnexo(ag, anexo)}
                      style={{ display: 'flex', alignItems: 'center', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--cor-erro)', padding: 0 }}
                      title="Remover anexo"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {receitaAtivaId === ag.id && (
              <div style={{ marginTop: 8 }}>
                <MemedPrescricao
                  agendamentoId={ag.id}
                  profissionalId={ag.profissional_id}
                  onFechar={() => setReceitaAtivaId(null)}
                  onEmitida={carregar}
                />
              </div>
            )}

            {receitaSistemaId === ag.id && (
              <ReceitaSistema
                agendamentoId={ag.id}
                pacienteNome={ag.paciente_nome}
                profissionalNome={ag.profissional_nome}
                onFechar={() => setReceitaSistemaId(null)}
                onEmitida={() => { setReceitaSistemaId(null); carregar() }}
              />
            )}

            {atestadoId === ag.id && (
              <AtestadoMedico
                agendamentoId={ag.id}
                pacienteNome={ag.paciente_nome}
                profissionalNome={ag.profissional_nome}
                onFechar={() => setAtestadoId(null)}
                onEmitido={() => { setAtestadoId(null); carregar() }}
              />
            )}

            {receituarioId === ag.id && (
              <ReceituarioEspecial
                agendamentoId={ag.id}
                pacienteNome={ag.paciente_nome}
                profissionalNome={ag.profissional_nome}
                onFechar={() => setReceituarioId(null)}
                onEmitido={() => { setReceituarioId(null); carregar() }}
              />
            )}

            {solicitacaoExameId === ag.id && (
              <SolicitacaoExame
                agendamentoId={ag.id}
                pacienteNome={ag.paciente_nome}
                profissionalNome={ag.profissional_nome}
                onFechar={() => setSolicitacaoExameId(null)}
                onEmitido={() => { setSolicitacaoExameId(null); carregar() }}
              />
            )}

            {!!receitas[ag.id]?.length && (
              <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--texto-terciario)' }}>
                  Receitas emitidas
                </div>
                {receitas[ag.id].map(r => (
                  <div key={r.id} style={{
                    display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px',
                    backgroundColor: 'var(--bg-input)', borderRadius: 5, fontSize: 12,
                  }}>
                    <FileSignature size={13} style={{ color: MEMED_COR, flexShrink: 0 }} />
                    <span style={{ color: 'var(--texto-terciario)', fontFamily: 'var(--fonte-mono)', fontSize: 11 }}>
                      {new Date(r.created_at).toLocaleDateString('pt-BR')}
                    </span>
                    <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--texto-principal)' }}>
                      {r.medicamentos || 'Receita emitida'}
                    </span>
                    {r.url_receita && (
                      <a
                        href={r.url_receita}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{ display: 'flex', alignItems: 'center', gap: 3, color: 'var(--cor-primaria)', fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap' }}
                      >
                        Ver/reimprimir <ExternalLink size={11} />
                      </a>
                    )}
                  </div>
                ))}
              </div>
            )}

            {!!receitasSistema[ag.id]?.length && (
              <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--texto-terciario)' }}>
                  Receitas do sistema emitidas
                </div>
                {receitasSistema[ag.id].map(r => (
                  <div key={r.id} style={{
                    display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px',
                    backgroundColor: 'var(--bg-input)', borderRadius: 5, fontSize: 12,
                  }}>
                    <FileText size={13} style={{ color: SISTEMA_COR, flexShrink: 0 }} />
                    <span style={{ color: 'var(--texto-terciario)', fontFamily: 'var(--fonte-mono)', fontSize: 11 }}>
                      {new Date(r.created_at).toLocaleDateString('pt-BR')}
                    </span>
                    <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--texto-principal)' }}>
                      {r.itens.map(it => it.medicamento_nome).join(', ') || 'Receita emitida'}
                    </span>
                    <button
                      type="button"
                      onClick={() => reimprimirReceitaSistema(r, ag)}
                      disabled={reimprimindoId === r.id}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 3,
                        background: 'none', border: 'none', cursor: 'pointer',
                        color: SISTEMA_COR, fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap',
                        padding: 0, opacity: reimprimindoId === r.id ? 0.6 : 1,
                      }}
                    >
                      {reimprimindoId === r.id
                        ? <Loader2 size={11} />
                        : <Printer size={11} />}
                      Ver/reimprimir
                    </button>
                  </div>
                ))}
              </div>
            )}

            {!!atestados[ag.id]?.length && (
              <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--texto-terciario)' }}>
                  Atestados emitidos
                </div>
                {atestados[ag.id].map(at => (
                  <div key={at.id} style={{
                    display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px',
                    backgroundColor: 'var(--bg-input)', borderRadius: 5, fontSize: 12,
                  }}>
                    <ClipboardCheck size={13} style={{ color: ATESTADO_COR, flexShrink: 0 }} />
                    <span style={{ color: 'var(--texto-terciario)', fontFamily: 'var(--fonte-mono)', fontSize: 11 }}>
                      {new Date(at.created_at).toLocaleDateString('pt-BR')}
                    </span>
                    <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--texto-principal)' }}>
                      {TIPO_ATESTADO_LABEL[at.tipo]}{at.tipo === 'AFASTAMENTO' && at.dias_afastamento ? ` — ${at.dias_afastamento} dia(s)` : ''}
                    </span>
                    <button
                      type="button"
                      onClick={() => reimprimirAtestado(at, ag)}
                      disabled={reimprimindoAtestadoId === at.id}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 3,
                        background: 'none', border: 'none', cursor: 'pointer',
                        color: ATESTADO_COR, fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap',
                        padding: 0, opacity: reimprimindoAtestadoId === at.id ? 0.6 : 1,
                      }}
                    >
                      {reimprimindoAtestadoId === at.id
                        ? <Loader2 size={11} />
                        : <Printer size={11} />}
                      Ver/reimprimir
                    </button>
                  </div>
                ))}
              </div>
            )}

            {!!receituarios[ag.id]?.length && (
              <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--texto-terciario)' }}>
                  Receituários de controle especial
                </div>
                {receituarios[ag.id].map(r => (
                  <div key={r.id} style={{
                    display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px',
                    backgroundColor: 'var(--bg-input)', borderRadius: 5, fontSize: 12,
                  }}>
                    <FileWarning size={13} style={{ color: RECEITUARIO_COR, flexShrink: 0 }} />
                    <span style={{ color: 'var(--texto-terciario)', fontFamily: 'var(--fonte-mono)', fontSize: 11 }}>
                      {new Date(r.created_at).toLocaleDateString('pt-BR')}
                    </span>
                    <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--texto-principal)' }}>
                      {r.prescricao.split('\n')[0] || 'Receituário emitido'}
                    </span>
                    <button
                      type="button"
                      onClick={() => reimprimirReceituario(r, ag)}
                      disabled={reimprimindoReceituarioId === r.id}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 3,
                        background: 'none', border: 'none', cursor: 'pointer',
                        color: RECEITUARIO_COR, fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap',
                        padding: 0, opacity: reimprimindoReceituarioId === r.id ? 0.6 : 1,
                      }}
                    >
                      {reimprimindoReceituarioId === r.id
                        ? <Loader2 size={11} />
                        : <Printer size={11} />}
                      Ver/reimprimir
                    </button>
                  </div>
                ))}
              </div>
            )}

            {!!solicitacoesExame[ag.id]?.length && (
              <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--texto-terciario)' }}>
                  Solicitações de exame
                </div>
                {solicitacoesExame[ag.id].map(s => (
                  <div key={s.id} style={{
                    display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px',
                    backgroundColor: 'var(--bg-input)', borderRadius: 5, fontSize: 12,
                  }}>
                    <FlaskConical size={13} style={{ color: SOLICITACAO_EXAME_COR, flexShrink: 0 }} />
                    <span style={{ color: 'var(--texto-terciario)', fontFamily: 'var(--fonte-mono)', fontSize: 11 }}>
                      {new Date(s.created_at).toLocaleDateString('pt-BR')}
                    </span>
                    <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--texto-principal)' }}>
                      {CARATER_EXAME_LABEL[s.caracter]} — {s.exames.split('\n')[0] || 'Solicitação emitida'}
                    </span>
                    <button
                      type="button"
                      onClick={() => reimprimirSolicitacaoExame(s, ag)}
                      disabled={reimprimindoSolicitacaoExameId === s.id}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 3,
                        background: 'none', border: 'none', cursor: 'pointer',
                        color: SOLICITACAO_EXAME_COR, fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap',
                        padding: 0, opacity: reimprimindoSolicitacaoExameId === s.id ? 0.6 : 1,
                      }}
                    >
                      {reimprimindoSolicitacaoExameId === s.id
                        ? <Loader2 size={11} />
                        : <Printer size={11} />}
                      Ver/reimprimir
                    </button>
                  </div>
                ))}
              </div>
            )}
          </>
        )

        return (
          <div key={ag.id} style={{ display: 'flex', gap: 12 }}>
            {/* Linha do tempo */}
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: 14, flexShrink: 0 }}>
              <div style={{
                width: 10, height: 10, borderRadius: '50%', marginTop: 14,
                backgroundColor: cor, border: '2px solid var(--bg-card)', boxShadow: `0 0 0 2px ${cor}`,
                flexShrink: 0,
              }} />
              {!ultimo && <div style={{ width: 2, flex: 1, backgroundColor: 'var(--borda-suave)', marginTop: 2 }} />}
            </div>

            {/* Card */}
            <div style={{ flex: 1, paddingBottom: 14, minWidth: 0 }}>
              <div style={{
                border: '1px solid var(--borda-media)', borderRadius: 6, overflow: 'hidden',
                backgroundColor: 'var(--bg-card)',
              }}>
                {/* Cabeçalho */}
                <button
                  type="button"
                  onClick={() => {
                    // Ao recolher, fecha também os painéis de Voa/Memed dessa consulta —
                    // senão reabrir o card remonta o MemedPrescricao sozinho, sem clique
                    // do usuário, reautenticando na Memed sem necessidade.
                    if (aberto) {
                      if (voaAtivoId === ag.id) setVoaAtivoId(null)
                      if (receitaAtivaId === ag.id) setReceitaAtivaId(null)
                    }
                    setAbertoId(aberto ? null : ag.id)
                  }}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 10, width: '100%',
                    padding: '10px 12px', background: 'none', border: 'none', cursor: 'pointer',
                    textAlign: 'left',
                  }}
                >
                  <div style={{ minWidth: 72 }}>
                    <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--texto-principal)' }}>
                      {dt.toLocaleDateString('pt-BR')}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--texto-terciario)', fontFamily: 'var(--fonte-mono)' }}>
                      {dt.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}
                    </div>
                  </div>

                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--texto-principal)' }}>
                      {ag.profissional_nome}
                      {(ag.tipo_descricao || ag.especialidade_descricao) && (
                        <span style={{ fontWeight: 400, color: 'var(--texto-secundario)' }}>
                          {' '}· {ag.tipo_descricao ?? ag.especialidade_descricao}
                        </span>
                      )}
                    </div>
                    {!aberto && resumo && (
                      <div style={{
                        fontSize: 11.5, color: 'var(--texto-terciario)', marginTop: 2,
                        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                      }}>
                        {resumo}
                      </div>
                    )}
                    {/* "Prontuário não preenchido" só faz sentido pra consulta que já aconteceu — AGUARDANDO
                        ainda é fila de espera (paciente não foi chamado), não existe prontuário a preencher
                        ainda; pra AGENDADO/CONFIRMADO/CANCELADO o badge de status ao lado já explica a linha. */}
                    {!aberto && !resumo && (ag.status === 'ATENDIDO' || ag.status === 'FALTOU') && (
                      <div style={{ fontSize: 11.5, color: 'var(--texto-terciario)', marginTop: 2, fontStyle: 'italic' }}>
                        Prontuário não preenchido
                      </div>
                    )}
                  </div>

                  <span style={{
                    fontSize: 10.5, fontWeight: 700, padding: '2px 8px', borderRadius: 10,
                    color: cor, backgroundColor: `${cor}1E`, flexShrink: 0,
                  }}>
                    {STATUS_LABEL[ag.status] ?? ag.status}
                  </span>

                  {aberto ? <ChevronUp size={16} style={{ color: 'var(--texto-terciario)', flexShrink: 0 }} />
                          : <ChevronDown size={16} style={{ color: 'var(--texto-terciario)', flexShrink: 0 }} />}
                </button>

                {/* Corpo expandido */}
                {aberto && (
                  <div style={{ borderTop: '1px solid var(--borda-suave)', padding: 12 }}>
                    {!editando ? (
                      <>
                        {prontuario ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                            <Campo icone={Stethoscope}    label="Queixas"                  valor={prontuario.queixas} />
                            <Campo icone={FileText}       label="HDA"                       valor={prontuario.hda} />
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                              <Campo icone={Users}        label="Antecedentes Familiares"   valor={prontuario.antecedentes_familiares} />
                              <Campo icone={User}         label="Antecedentes Pessoais"     valor={prontuario.antecedentes_pessoais} />
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                              <Campo icone={Activity}     label="Hábitos"                   valor={prontuario.habitos} />
                              <Campo icone={AlertTriangle} label="Alergias"                 valor={prontuario.alergias} />
                            </div>
                            <Campo icone={ClipboardList}  label="Exame Físico"              valor={prontuario.exame_fisico} />
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
                              <Campo icone={Scale}        label="Peso"                      valor={prontuario.peso != null ? `${prontuario.peso} kg` : null} />
                              <Campo icone={Scale}        label="IMC"                       valor={prontuario.imc != null ? String(prontuario.imc) : null} />
                              <Campo icone={HeartPulse}   label="Pressão"                   valor={prontuario.pressao} />
                            </div>
                            <Campo icone={FlaskConical}   label="Exames"                    valor={prontuario.exames} />
                            <Campo icone={FileText}       label="Diagnóstico"               valor={prontuario.diagnostico} destaque />
                            <Campo icone={Pill}           label="Medicação"                 valor={prontuario.medicacao} />
                            <Campo icone={ListChecks}     label="Outras Condutas"           valor={prontuario.outras_condutas} />

                            {!prontuario.queixas && !prontuario.hda && !prontuario.diagnostico && (
                              <div style={{ fontSize: 12, color: 'var(--texto-terciario)', fontStyle: 'italic' }}>
                                Nenhum dado clínico preenchido ainda.
                              </div>
                            )}
                          </div>
                        ) : (
                          <div style={{ fontSize: 12, color: 'var(--texto-terciario)', fontStyle: 'italic' }}>
                            {souAdmin
                              ? 'Prontuário ainda não preenchido para esta consulta.'
                              : 'Prontuário visível apenas para administradores.'}
                          </div>
                        )}

                        {souAdmin && (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
                            <button
                              type="button"
                              onClick={() => iniciarEdicao(ag)}
                              style={{
                                display: 'flex', alignItems: 'center', gap: 4,
                                padding: '5px 10px', fontSize: 11.5, fontWeight: 600,
                                background: 'none', border: '1px solid var(--borda-media)', borderRadius: 4,
                                cursor: 'pointer', color: 'var(--cor-primaria)',
                              }}
                            >
                              <Pencil size={12} /> {prontuario ? 'Editar prontuário' : 'Preencher prontuário'}
                            </button>
                          </div>
                        )}

                        {blocoDocumentos()}
                      </>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {/* Mantido montado após primeira abertura — só visibility muda, evita re-init do SDK */}
                        {voaMontadoId === ag.id && (
                          <div style={{ display: voaAtivoId === ag.id ? 'block' : 'none' }}>
                            <VoaPluginView
                              ref={voaRef}
                              agendamentoId={ag.id}
                              doctorId={ag.profissional_id}
                              patientId={pacienteId}
                              voaClinicalType={ag.tipo_voa_clinical_type}
                              contextoInicial={contextoVoa[ag.id]}
                              onFechar={encerrarVoa}
                              onDadosExtraidos={aplicarDadosVoa}
                              onDocumentoGerado={aplicarDocumentoVoa}
                              onStatusChange={(s: VoaStatus) => setVoaGravando(s === 'ready')}
                              onConsultaCriada={(voaId, tipo) => salvarVoaAtendimentoId(ag.id, voaId, tipo)}
                            />
                          </div>
                        )}
                        {preparandoVoaId === ag.id && (
                          <div style={{
                            display: 'flex', flexDirection: 'column', gap: 8, padding: 12,
                            border: `1px solid ${VOA_COR}55`, borderRadius: 8, backgroundColor: 'var(--bg-input)',
                          }}>
                            <div style={{ fontSize: 12.5, fontWeight: 700, color: VOA_COR }}>Contexto do atendimento</div>
                            <div style={{ fontSize: 11.5, color: 'var(--texto-terciario)' }}>
                              Opcional — busque o histórico do paciente ou digite direto. Esse texto é enviado
                              pra Voa antes de iniciar a gravação, como informação clínica adicional (não faz parte do que é gravado).
                            </div>
                            <textarea
                              value={contextoVoa[ag.id] ?? ''}
                              onChange={e => setContextoVoa(prev => ({ ...prev, [ag.id]: e.target.value }))}
                              placeholder="Ex: medicações em uso, alergias, diagnósticos anteriores..."
                              rows={5}
                              style={{
                                width: '100%', padding: '8px 10px', fontSize: 12.5, fontFamily: 'inherit',
                                border: '1px solid var(--borda-media)', borderRadius: 5, resize: 'vertical',
                                backgroundColor: 'var(--bg-card)', color: 'var(--texto-principal)',
                              }}
                            />
                            <div style={{ display: 'flex', gap: 6 }}>
                              <button
                                type="button"
                                onClick={() => buscarHistoricoVoa(ag.id)}
                                disabled={buscandoHistoricoVoaId === ag.id}
                                style={{
                                  display: 'flex', alignItems: 'center', gap: 5, width: 'fit-content',
                                  padding: '7px 12px', fontSize: 12, fontWeight: 600,
                                  background: 'none', border: '1px solid var(--borda-media)', borderRadius: 6,
                                  cursor: buscandoHistoricoVoaId === ag.id ? 'not-allowed' : 'pointer',
                                  color: 'var(--texto-secundario)', opacity: buscandoHistoricoVoaId === ag.id ? 0.6 : 1,
                                }}
                              >
                                {buscandoHistoricoVoaId === ag.id ? <Loader2 size={13} /> : <FileText size={13} />}
                                Buscar histórico do paciente
                              </button>
                              <button
                                type="button"
                                onClick={() => { abrirVoa(ag.id); setPreparandoVoaId(null) }}
                                style={{
                                  display: 'flex', alignItems: 'center', gap: 6, width: 'fit-content',
                                  padding: '7px 14px', fontSize: 12.5, fontWeight: 700,
                                  backgroundColor: VOA_COR, border: 'none', borderRadius: 6,
                                  cursor: 'pointer', color: '#fff',
                                }}
                              >
                                <Mic size={14} /> Iniciar atendimento
                              </button>
                              <button
                                type="button"
                                onClick={() => setPreparandoVoaId(null)}
                                style={{
                                  padding: '7px 12px', fontSize: 12, fontWeight: 600,
                                  background: 'none', border: 'none', cursor: 'pointer', color: 'var(--texto-terciario)',
                                }}
                              >
                                Cancelar
                              </button>
                            </div>
                          </div>
                        )}
                        {voaAtivoId !== ag.id && preparandoVoaId !== ag.id && (
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              type="button"
                              onClick={() => iniciarPreparoVoa(ag.id)}
                              style={{
                                display: 'flex', alignItems: 'center', gap: 7, width: 'fit-content',
                                padding: '9px 18px', fontSize: 13.5, fontWeight: 700,
                                backgroundColor: VOA_COR, border: 'none', borderRadius: 7,
                                cursor: 'pointer', color: '#fff',
                                boxShadow: `0 2px 6px ${VOA_COR}55`,
                              }}
                            >
                              <Mic size={16} />
                              {voaMontadoId === ag.id ? 'Retomar Voa' : 'Gravar com Voa'}
                            </button>
                            {voaMontadoId === ag.id && (
                              <button
                                type="button"
                                onClick={() => {
                                  if (!confirm('Encerrar a gravação da Voa desta consulta? Se ainda não copiou o documento gerado, você pode perder o conteúdo.')) return
                                  encerrarVoa()
                                }}
                                title="Encerra a gravação desta consulta — a Voa para de escutar em background"
                                style={{
                                  display: 'flex', alignItems: 'center', gap: 5, width: 'fit-content',
                                  padding: '9px 14px', fontSize: 12.5, fontWeight: 600,
                                  background: 'none', border: `1px solid ${VOA_COR}`, borderRadius: 7,
                                  cursor: 'pointer', color: VOA_COR,
                                }}
                              >
                                <X size={14} /> Encerrar gravação
                              </button>
                            )}
                          </div>
                        )}

                        {blocoDocumentos()}

                        <CampoEdit label="Queixas"                value={form.queixas}                 onChange={v => setForm(f => ({ ...f, queixas: v }))} />
                        <CampoEdit label="HDA"                    value={form.hda}                     onChange={v => setForm(f => ({ ...f, hda: v }))} />
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                          <CampoEdit label="Antecedentes Familiares" value={form.antecedentes_familiares} onChange={v => setForm(f => ({ ...f, antecedentes_familiares: v }))} />
                          <CampoEdit label="Antecedentes Pessoais"   value={form.antecedentes_pessoais}   onChange={v => setForm(f => ({ ...f, antecedentes_pessoais: v }))} />
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                          <CampoEdit label="Hábitos"                value={form.habitos}                 onChange={v => setForm(f => ({ ...f, habitos: v }))} />
                          <CampoEdit label="Alergias"                value={form.alergias}                onChange={v => setForm(f => ({ ...f, alergias: v }))} />
                        </div>
                        <CampoEdit label="Exame Físico"            value={form.exame_fisico}            onChange={v => setForm(f => ({ ...f, exame_fisico: v }))} />
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
                          <CampoEdit label="Peso (kg)"    area={false} placeholder="Ex: 80" value={form.peso}    onChange={v => setForm(f => ({ ...f, peso: v }))} />
                          <CampoEdit label="IMC"          area={false} placeholder="Ex: 24.5" value={form.imc}   onChange={v => setForm(f => ({ ...f, imc: v }))} />
                          <CampoEdit label="Pressão"      area={false} placeholder="Ex: 135x85mmHg" value={form.pressao} onChange={v => setForm(f => ({ ...f, pressao: v }))} />
                        </div>
                        <CampoEdit label="Exames"                  value={form.exames}                  onChange={v => setForm(f => ({ ...f, exames: v }))} />
                        <CampoEdit label="Diagnóstico"             value={form.diagnostico}             onChange={v => setForm(f => ({ ...f, diagnostico: v }))} />
                        <CampoEdit label="Medicação"               value={form.medicacao}               onChange={v => setForm(f => ({ ...f, medicacao: v }))} />
                        <CampoEdit label="Outras Condutas"         value={form.outras_condutas}         onChange={v => setForm(f => ({ ...f, outras_condutas: v }))} />

                        <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                          <button
                            type="button"
                            disabled={salvando}
                            onClick={() => salvar(ag)}
                            style={{
                              display: 'flex', alignItems: 'center', gap: 4,
                              padding: '6px 12px', fontSize: 12, fontWeight: 600,
                              backgroundColor: 'var(--cor-primaria)', color: '#fff',
                              border: 'none', borderRadius: 4, cursor: salvando ? 'not-allowed' : 'pointer',
                              opacity: salvando ? 0.7 : 1,
                            }}
                          >
                            <Save size={13} /> {salvando ? 'Salvando...' : 'Salvar'}
                          </button>
                          <button
                            type="button"
                            onClick={cancelarEdicao}
                            style={{
                              display: 'flex', alignItems: 'center', gap: 4,
                              padding: '6px 12px', fontSize: 12,
                              background: 'none', border: '1px solid var(--borda-media)', borderRadius: 4,
                              cursor: 'pointer', color: 'var(--texto-secundario)',
                            }}
                          >
                            <X size={13} /> Cancelar
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        )
      })}
    </div>
  )
})

const LEGADO_COR = '#6B7280'

const LEGADO_CAMPOS_LABEL: { chave: keyof ProntuarioLegadoRegistro; label: string }[] = [
  { chave: 'queixas',                  label: 'Queixas' },
  { chave: 'hda',                      label: 'HDA' },
  { chave: 'resumo_hda',                label: 'Resumo HDA' },
  { chave: 'resumo_historia_anterior',  label: 'Resumo história anterior' },
  { chave: 'antecedentes_familiares',   label: 'Antecedentes familiares' },
  { chave: 'antecedentes_pessoais',     label: 'Antecedentes pessoais' },
  { chave: 'habitos',                   label: 'Hábitos' },
  { chave: 'habitos_alimentares',       label: 'Hábitos alimentares' },
  { chave: 'alergias',                  label: 'Alergias' },
  { chave: 'exame_fisico',              label: 'Exame físico' },
  { chave: 'altura',                    label: 'Altura' },
  { chave: 'peso',                      label: 'Peso' },
  { chave: 'imc',                       label: 'IMC' },
  { chave: 'pressao',                   label: 'Pressão' },
  { chave: 'pa',                        label: 'PA' },
  { chave: 'fc',                        label: 'FC' },
  { chave: 'exames',                    label: 'Exames' },
  { chave: 'ecg',                       label: 'ECG' },
  { chave: 'rx',                        label: 'RX' },
  { chave: 'teste_esforco',             label: 'Teste esforço' },
  { chave: 'laboratorio',               label: 'Laboratório' },
  { chave: 'hdx_diagnostica',           label: 'Hipótese diagnóstica' },
  { chave: 'diagnostico',               label: 'Diagnóstico' },
  { chave: 'medicacao',                 label: 'Medicação' },
  { chave: 'medicacoes_em_uso',         label: 'Medicações em uso' },
  { chave: 'procedimento_cirurgico',    label: 'Procedimento cirúrgico' },
  { chave: 'exames_solicitados',        label: 'Exames solicitados' },
  { chave: 'outras_condutas',           label: 'Outras condutas' },
  { chave: 'fatos_importantes',         label: 'Fatos importantes' },
  { chave: 'risco',                     label: 'Risco' },
  { chave: 'outros',                    label: 'Outros' },
  { chave: 'observacoes',               label: 'Observações' },
  { chave: 'nota_sem_rotulo',           label: 'Observação adicional' },
  { chave: 'assinatura',                label: 'Assinatura' },
]

// Card somente-leitura pra um registro de tab_prontuario_legado (histórico importado de
// sistema legado, ex.: DOCTORS) — sem agendamento, sem edição/impressão, só exibição.
function CardHistoricoLegado({
  registro, ultimo, aberto, onToggle, souAdmin,
}: {
  registro: ProntuarioLegadoRegistro
  ultimo:   boolean
  aberto:   boolean
  onToggle: () => void
  souAdmin: boolean
}) {
  const dt = new Date(`${registro.data_consulta}T00:00:00`)
  const medico = registro.profissional_nome || registro.profissional_nome_origem || 'Médico não identificado'
  const camposPreenchidos = LEGADO_CAMPOS_LABEL.filter(({ chave }) => {
    const v = registro[chave]
    return typeof v === 'string' && v.trim() !== ''
  })
  const resumo = registro.diagnostico || registro.queixas

  return (
    <div style={{ display: 'flex', gap: 12 }}>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: 14, flexShrink: 0 }}>
        <div style={{
          width: 10, height: 10, borderRadius: '50%', marginTop: 14,
          backgroundColor: LEGADO_COR, border: '2px solid var(--bg-card)', boxShadow: `0 0 0 2px ${LEGADO_COR}`,
          flexShrink: 0,
        }} />
        {!ultimo && <div style={{ width: 2, flex: 1, backgroundColor: 'var(--borda-suave)', marginTop: 2 }} />}
      </div>

      <div style={{ flex: 1, paddingBottom: 14, minWidth: 0 }}>
        <div style={{
          border: '1px solid var(--borda-media)', borderRadius: 6, overflow: 'hidden',
          backgroundColor: 'var(--bg-card)',
        }}>
          <button
            type="button"
            onClick={onToggle}
            style={{
              display: 'flex', alignItems: 'center', gap: 10, width: '100%',
              padding: '10px 12px', background: 'none', border: 'none', cursor: 'pointer',
              textAlign: 'left',
            }}
          >
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--texto-principal)' }}>
                  {dt.toLocaleDateString('pt-BR')}{registro.hora_origem ? ` ${registro.hora_origem}` : ''}
                </span>
                <span style={{
                  fontSize: 10, fontWeight: 600, padding: '1px 6px', borderRadius: 10,
                  background: 'var(--bg-input)', color: 'var(--texto-secundario)', border: '1px solid var(--borda-suave)',
                }}>
                  {registro.tipo_consulta || 'consulta'} — importado do legado
                </span>
                {registro.origem_tipo_registro === 'agenda' && (
                  <span style={{
                    fontSize: 10, fontWeight: 600, padding: '1px 6px', borderRadius: 10,
                    background: 'var(--bg-input)', color: 'var(--texto-secundario)', border: '1px solid var(--borda-suave)',
                  }}>
                    só agenda, sem nota clínica
                  </span>
                )}
              </div>
              <div style={{ fontSize: 12, color: 'var(--texto-secundario)', marginTop: 2 }}>
                {medico}{resumo ? ` — ${resumo.split('\n')[0]}` : ''}
                {registro.convenio_origem ? ` · ${registro.convenio_origem}` : ''}
              </div>
            </div>
            {aberto ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>

          {aberto && (
            <div style={{ padding: '0 12px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
              {!souAdmin ? (
                <div style={{ fontSize: 12, color: 'var(--texto-terciario)', fontStyle: 'italic' }}>
                  Detalhes clínicos visíveis apenas para administradores.
                </div>
              ) : camposPreenchidos.length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--texto-terciario)' }}>Sem conteúdo clínico registrado.</div>
              ) : camposPreenchidos.map(({ chave, label }) => (
                <div key={chave}>
                  <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--texto-secundario)' }}>{label}</div>
                  <div style={{ fontSize: 12.5, color: 'var(--texto-principal)', whiteSpace: 'pre-wrap' }}>
                    {registro[chave] as string}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export default HistoricoClinico
