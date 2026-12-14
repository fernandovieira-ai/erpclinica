'use client'

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import {
  ChevronLeft, ChevronRight, Plus, CalendarDays, LayoutGrid, List,
  Stethoscope, RefreshCw, UserCheck, Search, Ban, Zap, CheckCircle2,
} from 'lucide-react'
import {
  format, startOfWeek, endOfWeek, addWeeks, subWeeks,
  addMonths, subMonths, startOfMonth, endOfMonth,
  eachDayOfInterval, isSameDay, parseISO, isToday,
  setHours, setMinutes, addDays, isSameMonth, startOfDay,
  differenceInMinutes,
} from 'date-fns'
import { ptBR } from 'date-fns/locale'
import { toast } from 'sonner'
import type { AgendamentoListItem, ProfissionalListItem } from '@/types/clinica.types'
import AgendamentoModal from '@/components/clinica/AgendamentoModal'
import NovoHorarioModal from '@/components/clinica/NovoHorarioModal'
import BloqueioAgendaModal from '@/components/clinica/BloqueioAgendaModal'
import FichaPacienteModal from '@/components/clinica/FichaPacienteModal'
import PacienteCheckInFormModal from '@/components/clinica/PacienteCheckInFormModal'

type ViewMode = 'dia' | 'semana' | 'mes' | 'lista' | 'confirmar'

// Computa os dias bloqueados para qualquer intervalo usando os dados já carregados
function computarIndisponíveis(
  inicio: Date,
  fim: Date,
  semana: Map<number, boolean>,
  excecoes: Map<string, boolean>,
): Set<string> {
  const result = new Set<string>()
  const dias = eachDayOfInterval({ start: inicio, end: fim }).slice(0, 42)
  for (const dia of dias) {
    const dataStr = format(dia, 'yyyy-MM-dd')
    if (excecoes.has(dataStr)) {
      if (excecoes.get(dataStr)) result.add(dataStr)
      continue
    }
    const ativo = semana.get(dia.getDay())
    if (ativo == null || !ativo) result.add(dataStr)
  }
  return result
}

const HORAS = Array.from({ length: 28 }, (_, i) => {
  const h = Math.floor(i / 2) + 7
  const m = i % 2 === 0 ? 0 : 30
  return { h, m, label: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}` }
})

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

function durMinutes(ag: AgendamentoListItem) {
  return (new Date(ag.data_hora_fim).getTime() - new Date(ag.data_hora_inicio).getTime()) / 60000
}

// Primeiro nome de quem criou o agendamento (ag.created_by = session.nome gravado no POST),
// pra exibir discreto no card sem ocupar espaço com o nome completo.
function criadorPrimeiroNome(ag: AgendamentoListItem) {
  return ag.created_by?.trim().split(/\s+/)[0] ?? null
}

// Tooltip completo (nome + data/hora) pro hover do card inteiro.
function criadorTooltip(ag: AgendamentoListItem) {
  if (!ag.created_by) return undefined
  return `Agendado por: ${ag.created_by}${ag.created_at ? ` em ${format(parseISO(ag.created_at), "dd/MM/yyyy HH:mm")}` : ''}`
}

const SLOT_H = 44

export default function AgendamentoPage() {
  const [view, setView]                   = useState<ViewMode>('dia')
  const [refDate, setRefDate]             = useState(new Date())
  const [selectedDay, setSelectedDay]     = useState(new Date())
  const [agendamentos, setAgendamentos]   = useState<AgendamentoListItem[]>([])
  const [profissionais, setProfissionais] = useState<ProfissionalListItem[]>([])
  const [profFiltro, setProfFiltro]       = useState<number>(0)
  const [logoStatus, setLogoStatus]       = useState<'loading' | 'ok' | 'error'>('loading')
  const [loading, setLoading]             = useState(false)
  const [calMes, setCalMes]               = useState(new Date())
  const [agsMes, setAgsMes]               = useState<Set<string>>(new Set())
  const [agsConfirmar, setAgsConfirmar]   = useState<AgendamentoListItem[]>([])

  const [modalOpen, setModalOpen]       = useState(false)
  const [modoEncaixe, setModoEncaixe]   = useState(false)
  const [editAg, setEditAg]             = useState<AgendamentoListItem | null>(null)
  const [slotInicio, setSlotInicio]     = useState<Date | null>(null)
  const [novoHorarioAg, setNovoHorarioAg] = useState<AgendamentoListItem | null>(null)
  const [buscaPacienteOpen, setBuscaPacienteOpen] = useState(false)
  const [buscandoSlot, setBuscandoSlot] = useState(false)
  // true enquanto a config do profissional filtrado (grade semanal/exceções/pausas) ainda não
  // chegou do servidor — usado pra não tratar "ainda não sei" como "bloqueado" (ver diasIndisponíveis)
  const [carregandoConfigProf, setCarregandoConfigProf] = useState(true)
  const [agendaSemanaRaw, setAgendaSemanaRaw]     = useState<Map<number, boolean>>(new Map())
  const [agendaConfigRaw, setAgendaConfigRaw]     = useState<Map<number, { hora_inicio: string; hora_fim: string; intervalo_min: number }>>(new Map())
  const [excecoesRaw, setExcecoesRaw]             = useState<Map<string, boolean>>(new Map())
  const [pausasRaw, setPausasRaw]                 = useState<Map<number, { hora_inicio: string; hora_fim: string; descricao: string | null }[]>>(new Map())
  // Bloqueios pontuais do profissional filtrado: motivo do dia todo bloqueado (exceção) e
  // faixas de horário bloqueadas por data ('YYYY-MM-DD')
  const [excecoesDesc, setExcecoesDesc]           = useState<Map<string, string | null>>(new Map())
  const [bloqueiosRaw, setBloqueiosRaw]           = useState<Map<string, { hora_inicio: string; hora_fim: string; motivo: string | null }[]>>(new Map())
  // Exceção com horário (nao_atende=false + hora_inicio/hora_fim): o profissional NÃO atende só
  // naquele intervalo da data (ex.: reunião) — fora dele vale a grade normal, igual um bloqueio
  // pontual. Tratado junto de bloqueiosRaw em bloqueioDoSlot() pra reaproveitar a mesma exibição.
  const [excecoesFaixaRaw, setExcecoesFaixaRaw]   = useState<Map<string, { hora_inicio: string; hora_fim: string; motivo: string | null }[]>>(new Map())
  const [bloqueioModalOpen, setBloqueioModalOpen] = useState(false)
  const [configAgendaAberta, setConfigAgendaAberta] = useState(false)
  const [agendaProf, setAgendaProf] = useState<Record<number, { hora_inicio: string; hora_fim: string; ativo: boolean; id?: number }>>({})
  const [salvandoAgenda, setSalvandoAgenda] = useState(false)

  const [modalPacienteOpen, setModalPacienteOpen] = useState(false)
  const [pacienteDados, setPacienteDados] = useState<any>(null)
  const [agendamentoAtual, setAgendamentoAtual] = useState<AgendamentoListItem | null>(null)
  const [agendamentosAtuais, setAgendamentosAtuais] = useState<AgendamentoListItem[]>([])
  const [modalPacienteOcultarFinalizar, setModalPacienteOcultarFinalizar] = useState(false)

  const [confirmarAtendidoAg, setConfirmarAtendidoAg] = useState<AgendamentoListItem | null>(null)
  const [marcandoAtendido, setMarcandoAtendido] = useState(false)

  // Relógio ao vivo para calcular tempo de espera em tempo real — só usado nos chips
  // "Aguardando" da Visão Dia e da Lista; nas outras views o tick só forçaria re-render
  // sem nenhum uso, então o interval fica parado fora delas.
  const [agora, setAgora] = useState(() => new Date())
  useEffect(() => {
    if (view !== 'dia' && view !== 'lista') return
    const id = setInterval(() => setAgora(new Date()), 30_000)
    return () => clearInterval(id)
  }, [view])

  function formatarTempoEspera(horario: string | null | undefined): string {
    if (!horario) return ''
    const min = differenceInMinutes(agora, parseISO(horario))
    if (min < 1) return '< 1 min'
    if (min < 60) return `${min} min`
    const h = Math.floor(min / 60)
    const m = min % 60
    return m === 0 ? `${h}h` : `${h}h ${m}min`
  }

  const periodo = useMemo(() => {
    if (view === 'dia') return { ini: selectedDay, fim: selectedDay }
    if (view === 'semana') {
      const ini = startOfWeek(refDate, { weekStartsOn: 0 })
      return { ini, fim: endOfWeek(refDate, { weekStartsOn: 0 }) }
    }
    return { ini: startOfMonth(refDate), fim: endOfMonth(refDate) }
  }, [view, refDate, selectedDay])

  // Config "por profissional" (grade semanal, exceções pontuais e pausas): só muda quando o
  // profissional filtrado muda, não a cada navegação de dia/semana/mês. Antes essas 3 chamadas
  // eram refeitas a cada clique nas setas de navegação da Visão Dia (periodo mudava a cada dia),
  // mesmo a resposta sendo idêntica — daí a demora perceptível ao passar dia a dia.
  const carregarConfigProfissional = useCallback(async () => {
    // Reset imediato (antes do fetch) — tanto na troca de profissional quanto no carregamento
    // inicial. Combinado com o guard de carregandoConfigProf em diasIndisponíveis, evita o flash
    // de "Profissional não atende" na tela inteira: enquanto os dados não chegam, diasIndisponíveis
    // fica vazio (nada bloqueado) em vez de computar sobre mapas zerados, que marcava todo dia
    // como indisponível (ativo == null) até a resposta do servidor chegar e corrigir.
    setCarregandoConfigProf(true)
    setAgendaSemanaRaw(new Map())
    setExcecoesRaw(new Map())
    setExcecoesDesc(new Map())
    setExcecoesFaixaRaw(new Map())
    setPausasRaw(new Map())
    if (!profFiltro) {
      // "Todos os profissionais": não há um único profissional para bloquear dias,
      // mas ainda carregamos a grade agregada (menor intervalo / maior faixa de horário
      // entre todos os profissionais ativos) para a grade da Visão Dia/Semana não ficar
      // mais grosseira do que o necessário.
      try {
        const resAgregado = await fetch('/api/clinica/agenda-profissional')
        const agregadoData = resAgregado.ok ? await resAgregado.json() : { dados: [] }
        const config = new Map<number, { hora_inicio: string; hora_fim: string; intervalo_min: number }>()
        for (const row of (agregadoData.dados ?? [])) {
          config.set(Number(row.dia_semana), {
            hora_inicio: row.hora_inicio,
            hora_fim: row.hora_fim,
            intervalo_min: Number(row.intervalo_min) || 30,
          })
        }
        setAgendaConfigRaw(config)
      } catch {
        setAgendaConfigRaw(new Map())
      }
      // profFiltro=0 nunca bloqueia dia nenhum (diasIndisponíveis já retorna vazio nesse caso),
      // então sempre seguro marcar como "pronto" aqui, sucesso ou falha.
      setCarregandoConfigProf(false)
      return
    }
    try {
      // Busca configuração semanal, exceções e pausas em paralelo (3 chamadas ao invés de N)
      const [resAgenda, resExcecoes, resPausas] = await Promise.all([
        fetch(`/api/clinica/agenda-profissional?profissional_id=${profFiltro}`),
        fetch(`/api/clinica/agenda-profissional-excecao?profissional_id=${profFiltro}`),
        fetch(`/api/clinica/agenda-profissional-pausa?profissional_id=${profFiltro}`),
      ])

      const agendaData   = resAgenda.ok   ? await resAgenda.json()   : { dados: [] }
      const excecoesData = resExcecoes.ok ? await resExcecoes.json() : { dados: [] }
      const pausasData   = resPausas.ok   ? await resPausas.json()   : { dados: [] }

      // Mapa: dia_semana (0-6) → ativo
      const semana = new Map<number, boolean>()
      // Mapa: dia_semana (0-6) → horário/intervalo configurado do profissional
      const config = new Map<number, { hora_inicio: string; hora_fim: string; intervalo_min: number }>()
      for (const row of (agendaData.dados ?? [])) {
        semana.set(Number(row.dia_semana), Boolean(row.ativo))
        if (row.ativo) {
          config.set(Number(row.dia_semana), {
            hora_inicio: row.hora_inicio,
            hora_fim: row.hora_fim,
            intervalo_min: Number(row.intervalo_min) || 30,
          })
        }
      }

      // Mapa: 'YYYY-MM-DD' → nao_atende
      const excecoes = new Map<string, boolean>()
      const excecoesDescMap = new Map<string, string | null>()
      // Exceção com horário (nao_atende=false + hora_inicio/hora_fim): profissional NÃO atende só
      // naquele intervalo da data — fora dele vale a grade normal (não substitui o expediente).
      const excecoesFaixa = new Map<string, { hora_inicio: string; hora_fim: string; motivo: string | null }[]>()
      for (const exc of (excecoesData.dados ?? [])) {
        const dataStr = typeof exc.data === 'string'
          ? exc.data.slice(0, 10)
          : format(new Date(exc.data), 'yyyy-MM-dd')
        excecoes.set(dataStr, Boolean(exc.nao_atende))
        excecoesDescMap.set(dataStr, exc.descricao ?? null)
        if (!exc.nao_atende && exc.hora_inicio && exc.hora_fim) {
          const lista = excecoesFaixa.get(dataStr) ?? []
          lista.push({ hora_inicio: exc.hora_inicio, hora_fim: exc.hora_fim, motivo: exc.descricao ?? null })
          excecoesFaixa.set(dataStr, lista)
        }
      }

      // Mapa: dia_semana (0-6) → pausas cadastradas naquele dia
      const pausas = new Map<number, { hora_inicio: string; hora_fim: string; descricao: string | null }[]>()
      for (const p of (pausasData.dados ?? [])) {
        const dia = Number(p.dia_semana)
        const lista = pausas.get(dia) ?? []
        lista.push({ hora_inicio: p.hora_inicio, hora_fim: p.hora_fim, descricao: p.descricao ?? null })
        pausas.set(dia, lista)
      }

      setAgendaSemanaRaw(semana)
      setAgendaConfigRaw(config)
      setExcecoesRaw(excecoes)
      setExcecoesDesc(excecoesDescMap)
      setExcecoesFaixaRaw(excecoesFaixa)
      setPausasRaw(pausas)
      setCarregandoConfigProf(false)
    } catch {
      // Falha silenciosa: carregandoConfigProf NÃO volta pra false aqui de propósito — se
      // virasse false com os mapas ainda vazios, diasIndisponíveis computaria sobre mapas
      // zerados e marcaria todo dia como bloqueado (ativo == null em computarIndisponíveis),
      // o oposto do que se quer numa falha de rede. Fica "carregando" até a próxima tentativa
      // (troca de profissional ou botão Atualizar) ter sucesso.
    }
  }, [profFiltro])

  // Bloqueios de faixa de horário (tab_agenda_profissional_bloqueio): o único dado aqui que
  // realmente depende do período visível — por isso fica separado, e é o único refeito a cada
  // navegação de dia/semana/mês.
  const carregarBloqueiosPeriodo = useCallback(async () => {
    if (!profFiltro) { setBloqueiosRaw(new Map()); return }
    // Reset imediato (antes do fetch) — evita que um bloqueio de faixa do profissional/período
    // anterior continue aparecendo na tela durante o tempo do fetch (mesmo raciocínio do reset
    // em carregarConfigProfissional).
    setBloqueiosRaw(new Map())
    try {
      const res = await fetch(
        `/api/clinica/agenda-profissional-bloqueio?profissional_id=${profFiltro}&inicio=${format(periodo.ini, 'yyyy-MM-dd')}&fim=${format(periodo.fim, 'yyyy-MM-dd')}`
      )
      const data = res.ok ? await res.json() : { dados: [] }
      // Mapa: 'YYYY-MM-DD' → faixas de horário bloqueadas só naquele dia
      const bloqueios = new Map<string, { hora_inicio: string; hora_fim: string; motivo: string | null }[]>()
      for (const b of (data.dados ?? [])) {
        const lista = bloqueios.get(b.data) ?? []
        lista.push({ hora_inicio: b.hora_inicio, hora_fim: b.hora_fim, motivo: b.motivo ?? null })
        bloqueios.set(b.data, lista)
      }
      setBloqueiosRaw(bloqueios)
    } catch {
      setBloqueiosRaw(new Map())
    }
  }, [profFiltro, periodo])

  // Recarga completa (grade semanal + exceções + pausas + bloqueios) — usada pelo botão
  // "Atualizar" e ao fechar o BloqueioAgendaModal, onde qualquer uma das 4 pode ter mudado.
  const carregarDiasIndisponíveis = useCallback(
    () => Promise.all([carregarConfigProfissional(), carregarBloqueiosPeriodo()]),
    [carregarConfigProfissional, carregarBloqueiosPeriodo],
  )

  // Dias indisponíveis (dia todo) para o período visível: exceção pontual cadastrada pra uma
  // data OU, na ausência dela, dia da semana não ativo na grade fixa. Cálculo 100% local a partir
  // dos dados já carregados — não dispara fetch, por isso atualiza instantaneamente ao navegar
  // dia a dia (antes dependia de refazer as 3 chamadas de config pra cada dia visitado).
  const diasIndisponíveis = useMemo(
    () => (profFiltro > 0 && !carregandoConfigProf)
      ? computarIndisponíveis(periodo.ini, periodo.fim, agendaSemanaRaw, excecoesRaw)
      : new Set<string>(),
    [profFiltro, periodo, agendaSemanaRaw, excecoesRaw, carregandoConfigProf],
  )

  const carregar = useCallback(async () => {
    setLoading(true)
    try {
      const sp = new URLSearchParams({
        inicio: format(periodo.ini, 'yyyy-MM-dd'),
        fim:    format(periodo.fim, 'yyyy-MM-dd'),
      })
      if (profFiltro) sp.set('profissional_id', String(profFiltro))
      const res = await fetch(`/api/clinica/agendamentos?${sp}`)
      if (!res.ok) { toast.error('Erro ao carregar agenda'); return }
      const data = await res.json()
      setAgendamentos(data.dados ?? [])
    } finally { setLoading(false) }
  }, [periodo, profFiltro])

  // Config do profissional (grade semanal/exceções/pausas): só refaz quando troca o profissional
  // filtrado — navegar dia/semana/mês não dispara essas 3 chamadas de novo.
  useEffect(() => { carregarConfigProfissional().catch(() => {}) }, [carregarConfigProfissional])
  // Bloqueios de faixa de horário: esse sim depende do período, refaz a cada navegação — mas é
  // só 1 chamada leve em vez das 4 de antes.
  useEffect(() => { carregarBloqueiosPeriodo().catch(() => {}) }, [carregarBloqueiosPeriodo])

  const carregarMes = useCallback(async () => {
    const ini = startOfMonth(calMes)
    const fim = endOfMonth(calMes)
    const sp = new URLSearchParams({
      inicio: format(ini, 'yyyy-MM-dd'),
      fim:    format(fim, 'yyyy-MM-dd'),
    })
    if (profFiltro) sp.set('profissional_id', String(profFiltro))
    const res = await fetch(`/api/clinica/agendamentos?${sp}`)
    if (!res.ok) return
    const data = await res.json()
    const dias = new Set<string>(
      (data.dados ?? []).map((a: AgendamentoListItem) =>
        format(parseISO(a.data_hora_inicio), 'yyyy-MM-dd')
      )
    )
    setAgsMes(dias)
  }, [calMes, profFiltro])

  // Aba "Confirmar" ignora o filtro de data (dia/semana/mês) selecionado:
  // sempre traz todos os agendamentos com status AGENDADO de hoje em diante.
  const carregarConfirmar = useCallback(async () => {
    const sp = new URLSearchParams({
      inicio: format(startOfDay(new Date()), 'yyyy-MM-dd'),
      status: 'AGENDADO',
      order:  'asc',
      limit:  '500',
    })
    if (profFiltro) sp.set('profissional_id', String(profFiltro))
    const res = await fetch(`/api/clinica/agendamentos?${sp}`)
    if (!res.ok) return
    const data = await res.json()
    setAgsConfirmar(data.dados ?? [])
  }, [profFiltro])

  // Recarga completa (edição, exclusão, reagendamento). A aba "Confirmar" só recarrega se estiver
  // aberta — ao abri-la o efeito abaixo já busca a lista.
  const recarregarAgenda = useCallback(() => {
    carregar()
    carregarMes()
    if (view === 'confirmar') carregarConfirmar()
  }, [carregar, carregarMes, carregarConfirmar, view])

  // Lançamento: o servidor devolve o agendamento pronto, então ele entra na grade na hora,
  // sem refazer as três listas. Sem item (edição/exclusão), recarrega normalmente.
  const aoSalvarAgendamento = useCallback((novo?: AgendamentoListItem) => {
    if (!novo) { recarregarAgenda(); return }
    // Fora do profissional filtrado, não aparece em nenhuma das visões atuais
    if (profFiltro && novo.profissional_id !== profFiltro) return

    const inicio = parseISO(novo.data_hora_inicio)
    const dia    = format(inicio, 'yyyy-MM-dd')
    const porHorario = (a: AgendamentoListItem, b: AgendamentoListItem) =>
      a.data_hora_inicio.localeCompare(b.data_hora_inicio)

    if (dia >= format(periodo.ini, 'yyyy-MM-dd') && dia <= format(periodo.fim, 'yyyy-MM-dd')) {
      setAgendamentos(prev => [...prev.filter(a => a.id !== novo.id), novo].sort(porHorario))
    }
    if (isSameMonth(inicio, calMes)) setAgsMes(prev => new Set(prev).add(dia))
    if (view === 'confirmar' && novo.status === 'AGENDADO' && dia >= format(startOfDay(new Date()), 'yyyy-MM-dd')) {
      setAgsConfirmar(prev => [...prev.filter(a => a.id !== novo.id), novo].sort(porHorario))
    }
  }, [recarregarAgenda, profFiltro, periodo, calMes, view])

  useEffect(() => {
    fetch('/api/clinica/profissionais').then(r => r.json()).then(d => {
      setProfissionais(d.dados ?? [])
    })
  }, [])

  // Se o usuário logado está vinculado a um profissional, pré-seleciona o filtro
  useEffect(() => {
    fetch('/api/auth/me').then(r => r.json()).then(d => {
      if (d.profissional_id) setProfFiltro(d.profissional_id)
    }).catch(() => {})
  }, [])

  useEffect(() => { carregar() }, [carregar])
  useEffect(() => { carregarMes() }, [carregarMes])
  useEffect(() => { if (view === 'confirmar') carregarConfirmar() }, [view, carregarConfirmar])

  // Dias indisponíveis para o mini calendário lateral (cobre a grade completa do mês)
  const diasIndisponíveisCal = useMemo(() => {
    if (!profFiltro || carregandoConfigProf) return new Set<string>()
    const ini = startOfWeek(startOfMonth(calMes), { weekStartsOn: 0 })
    const fim = endOfWeek(endOfMonth(calMes), { weekStartsOn: 0 })
    return computarIndisponíveis(ini, fim, agendaSemanaRaw, excecoesRaw)
  }, [profFiltro, calMes, agendaSemanaRaw, excecoesRaw, carregandoConfigProf])

  useEffect(() => {
    if (!isSameMonth(selectedDay, calMes)) setCalMes(selectedDay)
  }, [selectedDay])

  // Grade de horários da Visão Dia: segue o intervalo/horário configurado do dia da
  // semana em `agendaConfigRaw` — que é o do profissional filtrado quando um profissional
  // está selecionado, ou o agregado (menor intervalo / maior faixa) de todos os
  // profissionais ativos quando o filtro é "Todos". Agendamentos com horário fora da
  // grade resultante (ex.: digitados manualmente) ganham uma linha própria em vez de
  // ficarem ocultos.
  const horasDia = useMemo(() => {
    const cfg = agendaConfigRaw.get(selectedDay.getDay())
    let base: { h: number; m: number }[] = []
    let fimConfiguradoMin: number | null = null

    if (cfg && cfg.hora_inicio && cfg.hora_fim) {
      const [hIni, mIni] = cfg.hora_inicio.split(':').map(Number)
      const [hFim, mFim] = cfg.hora_fim.split(':').map(Number)
      const passo = cfg.intervalo_min > 0 ? cfg.intervalo_min : 30
      const fimMin = hFim * 60 + mFim
      fimConfiguradoMin = fimMin
      let cur = hIni * 60 + mIni
      while (cur < fimMin) {
        base.push({ h: Math.floor(cur / 60), m: cur % 60 })
        cur += passo
      }
    } else {
      base = HORAS.map(s => ({ h: s.h, m: s.m }))
    }

    const chaves = new Set(base.map(s => s.h * 60 + s.m))
    for (const ag of agendamentos) {
      const ini = parseISO(ag.data_hora_inicio)
      if (!isSameDay(ini, selectedDay)) continue
      const chave = ini.getHours() * 60 + ini.getMinutes()
      if (!chaves.has(chave)) {
        chaves.add(chave)
        base.push({ h: ini.getHours(), m: ini.getMinutes() })
      }
    }

    base.sort((a, b) => (a.h * 60 + a.m) - (b.h * 60 + b.m))

    const linhas = base.map((s, i) => {
      const atualMin = s.h * 60 + s.m
      const proxMin  = i + 1 < base.length ? base[i + 1].h * 60 + base[i + 1].m : atualMin + 30
      return {
        h: s.h, m: s.m,
        dur: Math.max(proxMin - atualMin, 5),
        label: `${String(s.h).padStart(2, '0')}:${String(s.m).padStart(2, '0')}`,
        isFim: false,
      }
    })

    // Linha de encerramento: mostra o horário configurado de fim de atendimento do
    // profissional (ex.: 18:00), mesmo que nenhum slot de início caiba exatamente ali.
    // Não é clicável — não sobra tempo hábil pra iniciar um novo atendimento nesse ponto.
    if (fimConfiguradoMin != null) {
      const ultimaMin = linhas.length ? linhas[linhas.length - 1].h * 60 + linhas[linhas.length - 1].m : -1
      if (fimConfiguradoMin > ultimaMin) {
        linhas.push({
          h: Math.floor(fimConfiguradoMin / 60),
          m: fimConfiguradoMin % 60,
          dur: 0,
          label: `${String(Math.floor(fimConfiguradoMin / 60)).padStart(2, '0')}:${String(fimConfiguradoMin % 60).padStart(2, '0')}`,
          isFim: true,
        })
      }
    }

    return linhas
  }, [selectedDay, agendaConfigRaw, agendamentos])

  // Grade da Visão Semana: como a mesma grade de linhas é compartilhada pelos 7 dias,
  // usa o menor intervalo e a faixa de horário mais ampla entre os dias da semana
  // presentes em `agendaConfigRaw` (funciona tanto para 1 profissional quanto para
  // "Todos", com qualquer quantidade de profissionais cadastrados). Qualquer horário
  // de agendamento não coberto também vira uma linha extra, como segurança.
  const horasSemana = useMemo(() => {
    let base: { h: number; m: number }[] = []
    let fimConfiguradoMin: number | null = null

    if (agendaConfigRaw.size > 0) {
      let passo = Infinity, inicioMin = Infinity, fimMin = -Infinity
      for (const cfg of agendaConfigRaw.values()) {
        if (!cfg.hora_inicio || !cfg.hora_fim) continue
        const [hIni, mIni] = cfg.hora_inicio.split(':').map(Number)
        const [hFim, mFim] = cfg.hora_fim.split(':').map(Number)
        passo     = Math.min(passo, cfg.intervalo_min > 0 ? cfg.intervalo_min : 30)
        inicioMin = Math.min(inicioMin, hIni * 60 + mIni)
        fimMin    = Math.max(fimMin, hFim * 60 + mFim)
      }
      if (Number.isFinite(passo) && Number.isFinite(inicioMin) && Number.isFinite(fimMin)) {
        fimConfiguradoMin = fimMin
        for (let cur = inicioMin; cur < fimMin; cur += passo) {
          base.push({ h: Math.floor(cur / 60), m: cur % 60 })
        }
      }
    }

    if (base.length === 0) base = HORAS.map(s => ({ h: s.h, m: s.m }))

    const chaves = new Set(base.map(s => s.h * 60 + s.m))
    for (const ag of agendamentos) {
      const ini = parseISO(ag.data_hora_inicio)
      if (ini < periodo.ini || ini > periodo.fim) continue
      const chave = ini.getHours() * 60 + ini.getMinutes()
      if (!chaves.has(chave)) {
        chaves.add(chave)
        base.push({ h: ini.getHours(), m: ini.getMinutes() })
      }
    }
    base.sort((a, b) => (a.h * 60 + a.m) - (b.h * 60 + b.m))

    const linhas = base.map(s => ({
      ...s,
      label: `${String(s.h).padStart(2, '0')}:${String(s.m).padStart(2, '0')}`,
      isFim: false,
    }))

    // Linha de encerramento: mostra o horário configurado de fim de expediente
    // (ex.: 18:00), mesmo que o último slot de início seja anterior a ele (ex.: 17:45).
    if (fimConfiguradoMin != null) {
      const ultimaMin = linhas.length ? linhas[linhas.length - 1].h * 60 + linhas[linhas.length - 1].m : -1
      if (fimConfiguradoMin > ultimaMin) {
        linhas.push({
          h: Math.floor(fimConfiguradoMin / 60),
          m: fimConfiguradoMin % 60,
          label: `${String(Math.floor(fimConfiguradoMin / 60)).padStart(2, '0')}:${String(fimConfiguradoMin % 60).padStart(2, '0')}`,
          isFim: true,
        })
      }
    }

    return linhas
  }, [agendamentos, periodo, agendaConfigRaw])

  // Pausas do profissional filtrado (almoço etc.) que valem para `dia` — nulas se não há
  // profissional selecionado (pausa é por profissional) ou se `dia` tem exceção de dia todo
  // bloqueado (nao_atende=true sobrepõe a grade semanal por completo). Uma exceção com horário
  // (nao_atende=false) NÃO sobrepõe mais o dia — mesma regra do servidor em
  // avaliarDisponibilidade/lib/clinica/disponibilidade.ts — então a pausa continua valendo.
  function pausasParaDia(dia: Date): { hora_inicio: string; hora_fim: string; descricao: string | null }[] {
    if (!profFiltro) return []
    if (excecoesRaw.get(format(dia, 'yyyy-MM-dd')) === true) return []
    return pausasRaw.get(dia.getDay()) ?? []
  }

  // Se o slot [inícioMin, inícioMin+dur) cai (mesmo parcialmente) dentro de alguma pausa do dia
  function pausaDoSlot(
    dia: Date, inicioMin: number, dur: number,
  ): { hora_inicio: string; hora_fim: string; descricao: string | null } | null {
    const fimMin = inicioMin + dur
    for (const p of pausasParaDia(dia)) {
      const [ph, pm]   = p.hora_inicio.split(':').map(Number)
      const [pfh, pfm] = p.hora_fim.split(':').map(Number)
      // Fim da pausa é inclusivo: o slot que começa exatamente no minuto de fim também fica
      // bloqueado — o profissional só volta a ficar disponível no slot seguinte (decisão do
      // cliente: pausa 10:30–13:00 não libera o horário das 13:00, só o próximo).
      if (inicioMin <= pfh * 60 + pfm && fimMin > ph * 60 + pm) return p
    }
    return null
  }

  // Faixa bloqueada pontualmente (tab_agenda_profissional_bloqueio) OU exceção com horário
  // (tab_agenda_profissional_excecao, nao_atende=false — profissional não atende só naquele
  // intervalo) que cobre, mesmo em parte, o slot [inícioMin, inícioMin+dur) de `dia`. Diferente
  // da pausa, vale por cima da grade semanal normal.
  function bloqueioDoSlot(
    dia: Date, inicioMin: number, dur: number,
  ): { hora_inicio: string; hora_fim: string; motivo: string | null } | null {
    if (!profFiltro) return null
    const fimMin = inicioMin + dur
    const diaStr = format(dia, 'yyyy-MM-dd')
    const faixas = [...(bloqueiosRaw.get(diaStr) ?? []), ...(excecoesFaixaRaw.get(diaStr) ?? [])]
    for (const b of faixas) {
      const [bh, bm]   = b.hora_inicio.split(':').map(Number)
      const [bfh, bfm] = b.hora_fim.split(':').map(Number)
      if (inicioMin < bfh * 60 + bfm && fimMin > bh * 60 + bm) return b
    }
    return null
  }

  function navAnterior() {
    if (view === 'dia') setSelectedDay(d => addDays(d, -1))
    else if (view === 'semana') setRefDate(d => subWeeks(d, 1))
    else setRefDate(d => subMonths(d, 1))
  }
  function navProximo() {
    if (view === 'dia') setSelectedDay(d => addDays(d, 1))
    else if (view === 'semana') setRefDate(d => addWeeks(d, 1))
    else setRefDate(d => addMonths(d, 1))
  }

  function abrirNovo(dia: Date, hora?: { h: number; m: number }) {
    const dt = hora ? setMinutes(setHours(dia, hora.h), hora.m) : setHours(dia, 8)
    setEditAg(null)
    setSlotInicio(dt)
    setModoEncaixe(false)
    setModalOpen(true)
  }

  function abrirEditar(ag: AgendamentoListItem, e: React.MouseEvent) {
    e.stopPropagation()
    setEditAg(ag)
    setSlotInicio(null)
    setModoEncaixe(false)
    setModalOpen(true)
  }

  // Encaixe: abre o modal já marcado pra furar conflito de horário + disponibilidade do
  // profissional de forma explícita (usuário escolhe paciente/horário normalmente) — ver
  // novos/68_agendamento_encaixe.sql
  function abrirEncaixe() {
    setEditAg(null)
    setSlotInicio(null)
    setModoEncaixe(true)
    setModalOpen(true)
  }

  function abrirNovoHorario(ag: AgendamentoListItem, e: React.MouseEvent) {
    e.stopPropagation()
    setNovoHorarioAg(ag)
  }

  function abrirAgendamentoDaConsultaPaciente(ag: AgendamentoListItem) {
    setBuscaPacienteOpen(false)
    setEditAg(ag)
    setSlotInicio(null)
    setModoEncaixe(false)
    setModalOpen(true)
  }

  async function marcarChegada(ag: AgendamentoListItem, e: React.MouseEvent) {
    e.stopPropagation()
    const novoStatus = ag.status === 'AGUARDANDO' ? 'CONFIRMADO' : 'AGUARDANDO'
    const res = await fetch(`/api/clinica/agendamentos/${ag.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: novoStatus }),
    })
    if (res.ok) {
      carregar()
    } else {
      toast.error('Erro ao atualizar status do paciente')
    }
  }

  function pedirConfirmacaoAtendido(ag: AgendamentoListItem, e: React.MouseEvent) {
    e.stopPropagation()
    setConfirmarAtendidoAg(ag)
  }

  async function confirmarMarcarAtendido() {
    if (!confirmarAtendidoAg) return
    setMarcandoAtendido(true)
    const res = await fetch(`/api/clinica/agendamentos/${confirmarAtendidoAg.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'ATENDIDO', origem: 'agenda_exame' }),
    })
    setMarcandoAtendido(false)
    if (res.ok) {
      toast.success('Exame marcado como atendido!')
      setConfirmarAtendidoAg(null)
      carregar()
    } else {
      const data = await res.json().catch(() => null)
      toast.error(data?.erro ?? 'Erro ao marcar exame como atendido')
    }
  }

  async function confirmarAgendamento(ag: AgendamentoListItem, e: React.MouseEvent) {
    e.stopPropagation()
    const res = await fetch(`/api/clinica/agendamentos/${ag.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'CONFIRMADO' }),
    })
    if (res.ok) {
      toast.success('Agendamento confirmado!')
      carregar()
      carregarConfirmar()
    } else {
      toast.error('Erro ao confirmar agendamento')
    }
  }

  async function cancelarAgendamento(ag: AgendamentoListItem, e: React.MouseEvent) {
    e.stopPropagation()
    if (!confirm(`Cancelar o agendamento de ${ag.paciente_nome}?`)) return
    const res = await fetch(`/api/clinica/agendamentos/${ag.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'CANCELADO' }),
    })
    if (res.ok) {
      toast.success('Agendamento cancelado.')
      carregar()
      carregarConfirmar()
    } else {
      toast.error('Erro ao cancelar agendamento')
    }
  }

  async function abrirModalPaciente(ag: AgendamentoListItem, e: React.MouseEvent, ocultarFinalizar = false) {
    e.stopPropagation()
    try {
      const res = await fetch(`/api/cadastro/pessoas/${ag.paciente_id}`)
      if (res.ok) {
        const data = await res.json()
        const diaAg = format(parseISO(ag.data_hora_inicio), 'yyyy-MM-dd')
        const todosNoDia = agendamentos.filter(a =>
          a.paciente_id === ag.paciente_id &&
          format(parseISO(a.data_hora_inicio), 'yyyy-MM-dd') === diaAg
        ).sort((a, b) => new Date(a.data_hora_inicio).getTime() - new Date(b.data_hora_inicio).getTime())
        setPacienteDados(data)
        setAgendamentoAtual(ag)
        setAgendamentosAtuais(todosNoDia.length > 1 ? todosNoDia : [])
        setModalPacienteOcultarFinalizar(ocultarFinalizar)
        setModalPacienteOpen(true)
      }
    } catch (err) {
      toast.error('Erro ao carregar dados do paciente')
    }
  }

  function fecharModalPaciente() {
    setModalPacienteOpen(false)
    setPacienteDados(null)
    setAgendamentoAtual(null)
    setAgendamentosAtuais([])
    setModalPacienteOcultarFinalizar(false)
  }

  function abrirNovoProximoDisponivel() {
    if (!profFiltro) {
      toast.warning('Selecione um profissional no filtro antes de criar um novo agendamento.')
      return
    }
    setEditAg(null)
    setSlotInicio(null)
    setModoEncaixe(false)
    setModalOpen(true)
  }

  const tituloNav = useMemo(() => {
    if (view === 'dia')
      return format(selectedDay, "EEEE, d 'de' MMMM", { locale: ptBR })
    if (view === 'semana') {
      const ini = startOfWeek(refDate, { weekStartsOn: 0 })
      const fim = endOfWeek(refDate, { weekStartsOn: 0 })
      return `${format(ini, "d 'de' MMM", { locale: ptBR })} – ${format(fim, "d 'de' MMM yyyy", { locale: ptBR })}`
    }
    return format(refDate, "MMMM 'de' yyyy", { locale: ptBR })
  }, [view, refDate, selectedDay])

  // ── Mini Calendário ──────────────────────────────────────────
  function renderSidebar() {
    const primeiroDia  = startOfMonth(calMes)
    const gradeInicio  = startOfWeek(primeiroDia, { weekStartsOn: 0 })
    const gradeFim     = endOfWeek(endOfMonth(calMes), { weekStartsOn: 0 })
    const diasGrade    = eachDayOfInterval({ start: gradeInicio, end: gradeFim })

    return (
      <div style={{
        width: 236, flexShrink: 0,
        borderLeft: '0.5px solid var(--borda-suave)',
        display: 'flex', flexDirection: 'column',
        overflow: 'auto',
      }}>
        {/* Ações rápidas */}
        <div style={{ padding: '12px 14px 8px', borderBottom: '0.5px solid var(--borda-suave)' }}>
          <button
            onClick={() => setBuscaPacienteOpen(true)}
            style={{
              width: '100%',
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
              padding: '7px 10px', fontSize: 11.5, fontWeight: 600,
              background: 'none', border: '1px dashed var(--cor-primaria)', borderRadius: 5,
              color: 'var(--cor-primaria)', cursor: 'pointer',
            }}
          >
            <Search size={12} /> Consultar Paciente
          </button>

          <button
            onClick={() => setBloqueioModalOpen(true)}
            title="Bloquear o dia todo ou uma faixa de horário de um profissional (pontual, não altera a grade fixa)"
            style={{
              width: '100%', marginTop: 6,
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
              padding: '7px 10px', fontSize: 11.5, fontWeight: 600,
              background: 'none', border: '1px dashed #E24B4A', borderRadius: 5,
              color: '#E24B4A', cursor: 'pointer',
            }}
          >
            <Ban size={12} /> Bloquear Agenda
          </button>

          <button
            onClick={abrirEncaixe}
            title="Criar um agendamento furando o conflito de horário e a disponibilidade do profissional — ação explícita, fica marcada como encaixe"
            style={{
              width: '100%', marginTop: 6,
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
              padding: '7px 10px', fontSize: 11.5, fontWeight: 600,
              background: 'none', border: '1px dashed #F59E0B', borderRadius: 5,
              color: '#F59E0B', cursor: 'pointer',
            }}
          >
            <Zap size={12} /> Encaixar Paciente
          </button>
        </div>

        {/* Navegação do mês */}
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          padding: '14px 12px 10px',
          borderBottom: '0.5px solid var(--borda-suave)',
        }}>
          <button
            onClick={() => setCalMes(d => subMonths(d, 1))}
            style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 4, color: 'var(--texto-terciario)', display: 'flex', alignItems: 'center', borderRadius: 4 }}
          >
            <ChevronLeft size={14} />
          </button>
          <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--texto-principal)', textTransform: 'capitalize' }}>
            {format(calMes, 'MMMM yyyy', { locale: ptBR })}
          </span>
          <button
            onClick={() => setCalMes(d => addMonths(d, 1))}
            style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 4, color: 'var(--texto-terciario)', display: 'flex', alignItems: 'center', borderRadius: 4 }}
          >
            <ChevronRight size={14} />
          </button>
        </div>

        {/* Grade do mini calendário */}
        <div style={{ padding: '8px 10px 12px' }}>
          {/* Cabeçalho dias da semana */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', marginBottom: 2 }}>
            {['D', 'S', 'T', 'Q', 'Q', 'S', 'S'].map((d, i) => (
              <div key={i} style={{
                textAlign: 'center', fontSize: 10, fontWeight: 700,
                color: 'var(--texto-terciario)', padding: '4px 0',
              }}>
                {d}
              </div>
            ))}
          </div>

          {/* Dias */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', rowGap: 1 }}>
            {diasGrade.map(dia => {
              const key          = format(dia, 'yyyy-MM-dd')
              const isSelected   = isSameDay(dia, selectedDay)
              const mesAtual     = isSameMonth(dia, calMes)
              const temAg        = agsMes.has(key)
              const hoje         = isToday(dia)
              const indisponível = profFiltro > 0 && mesAtual && diasIndisponíveisCal.has(key)

              return (
                <div
                  key={key}
                  onClick={() => {
                    if (!indisponível) {
                      setSelectedDay(dia)
                      if (view !== 'dia') setView('dia')
                    }
                  }}
                  title={indisponível ? 'Profissional não atende neste dia' : undefined}
                  style={{
                    display: 'flex', flexDirection: 'column', alignItems: 'center',
                    cursor: indisponível ? 'not-allowed' : 'pointer', paddingBottom: 2,
                  }}
                >
                  <div style={{
                    width: 26, height: 26,
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    borderRadius: '50%',
                    fontSize: 11,
                    fontWeight: isSelected || hoje ? 700 : 400,
                    color: isSelected
                      ? '#fff'
                      : hoje
                      ? 'var(--cor-primaria)'
                      : 'var(--texto-principal)',
                    background: isSelected
                      ? 'var(--cor-primaria)'
                      : hoje && !isSelected
                      ? 'var(--cor-primaria-light)'
                      : indisponível
                      ? 'rgba(0,0,0,0.07)'
                      : 'transparent',
                    transition: 'background 0.1s',
                    opacity: !mesAtual ? 0.4 : indisponível ? 0.45 : 1,
                  }}>
                    {format(dia, 'd')}
                  </div>
                  <div style={{
                    width: 4, height: 4, borderRadius: '50%',
                    background: isSelected
                      ? 'rgba(255,255,255,0.6)'
                      : 'var(--cor-primaria)',
                    opacity: temAg && mesAtual && !indisponível ? 1 : 0,
                    marginTop: 1,
                  }} />
                </div>
              )
            })}
          </div>
        </div>

        {/* Legenda */}
        <div style={{ padding: '12px 14px', borderTop: '0.5px solid var(--borda-suave)' }}>
          <div style={{
            fontSize: 10, fontWeight: 700, color: 'var(--texto-terciario)',
            textTransform: 'uppercase', letterSpacing: '.06em', marginBottom: 10,
          }}>
            Legenda
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', columnGap: 10 }}>
            {[['AGENDADO', 'ATENDIDO'], ['CONFIRMADO', 'FALTOU'], ['AGUARDANDO', 'CANCELADO']].flatMap(([esq, dir]) => [
              <div key={esq} style={{
                display: 'flex', alignItems: 'center', gap: 7,
                fontSize: 12, color: 'var(--texto-secundario)', marginBottom: 7,
              }}>
                <div style={{ width: 9, height: 9, borderRadius: 2, background: STATUS_COLOR[esq], flexShrink: 0 }} />
                {STATUS_LABEL[esq]}
              </div>,
              <div key={dir} style={{
                display: 'flex', alignItems: 'center', gap: 7,
                fontSize: 12, color: 'var(--texto-secundario)', marginBottom: 7,
              }}>
                <div style={{ width: 9, height: 9, borderRadius: 2, background: STATUS_COLOR[dir], flexShrink: 0 }} />
                {STATUS_LABEL[dir]}
              </div>,
            ])}
          </div>
        </div>

        {/* Logo da empresa (cadastro > Dados Gerais) — empurrada pro rodapé via marginTop: auto */}
        {logoStatus !== 'error' && (
          <div style={{
            marginTop: 'auto',
            display: 'flex', justifyContent: 'center',
            padding: '22px 14px',
            borderTop: '0.5px solid var(--borda-suave)',
          }}>
            {/* Img direta na página (não via fetch+state) — o navegador cacheia
                nativamente entre navegações, sem custo extra de JSON/round-trip */}
            <img
              src="/api/cadastro/empresas/logo"
              alt=""
              onLoad={() => setLogoStatus('ok')}
              onError={() => setLogoStatus('error')}
              style={{
                maxHeight: 140, maxWidth: '100%', objectFit: 'contain',
                visibility: logoStatus === 'ok' ? 'visible' : 'hidden',
              }}
            />
          </div>
        )}
      </div>
    )
  }

  // ── Visão Dia ─────────────────────────────────────────────────
  function renderDia() {
    const agsHoje = agendamentos.filter(ag =>
      isSameDay(parseISO(ag.data_hora_inicio), selectedDay)
    )
    // Encaixe ignora conflito/disponibilidade do profissional (pode ter a mesma hora de outro
    // agendamento) — por isso fica fora da grade, numa lista própria, pra não competir
    // visualmente com os agendamentos normais. Ver novos/68_agendamento_encaixe.sql
    const agsHojeGrade    = agsHoje.filter(ag => !ag.eh_encaixe)
    const agsHojeEncaixes = agsHoje
      .filter(ag => ag.eh_encaixe)
      .sort((a, b) => a.data_hora_inicio.localeCompare(b.data_hora_inicio))
    // Faz o parseISO uma vez por agendamento (não a cada slot da grade) — o resto da
    // lógica abaixo (filter por início exato / some por sobreposição) continua igual.
    const agsHojeGradeParsed = agsHojeGrade.map(ag => ({
      ag,
      ini: parseISO(ag.data_hora_inicio),
      fim: parseISO(ag.data_hora_fim),
    }))

    const agora = new Date()
    const minutoAtual = agora.getHours() * 60 + agora.getMinutes()

    // Dia inteiro bloqueado (só vale com um profissional filtrado): exceção pontual cadastrada
    // pra essa data OU, na ausência dela, dia da semana não ativo na config fixa do profissional
    // — mesma regra de computarIndisponíveis(), usada pelo mini calendário e pelas visões
    // Semana/Mês/Lista (diasIndisponíveis já cobre as duas fontes pro dia selecionado).
    const diaStr = format(selectedDay, 'yyyy-MM-dd')
    const temExcecaoEspecifica = excecoesRaw.get(diaStr) === true
    const diaBloqueadoInteiro = profFiltro > 0 && diasIndisponíveis.has(diaStr)
    const faixasBloqueadasDia = profFiltro > 0
      ? [...(bloqueiosRaw.get(diaStr) ?? []), ...(excecoesFaixaRaw.get(diaStr) ?? [])]
      : []

    return (
      <div style={{ flex: 1, overflow: 'auto' }}>
        {/* Cabeçalho do dia */}
        <div style={{
          padding: '10px 16px',
          borderBottom: '0.5px solid var(--borda-suave)',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          flexShrink: 0,
        }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--texto-principal)', textTransform: 'capitalize' }}>
            {format(selectedDay, "EEEE, d 'de' MMMM 'de' yyyy", { locale: ptBR })}
          </div>
          <div style={{
            fontSize: 12, color: 'var(--texto-terciario)',
            background: 'var(--bg-hover)', padding: '2px 10px', borderRadius: 20,
          }}>
            {agsHoje.length} agendamento{agsHoje.length !== 1 ? 's' : ''}
          </div>
        </div>

        {/* Aviso de bloqueio pontual (dia todo ou faixas de horário) */}
        {(diaBloqueadoInteiro || faixasBloqueadasDia.length > 0) && (
          <div style={{
            padding: '8px 16px', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
            background: 'rgba(226,75,74,0.07)', borderBottom: '0.5px solid var(--borda-suave)',
            fontSize: 12, color: 'var(--texto-secundario)',
          }}>
            <Ban size={13} style={{ color: '#E24B4A', flexShrink: 0 }} />
            <span style={{ flex: 1, minWidth: 0 }}>
              {diaBloqueadoInteiro
                ? temExcecaoEspecifica
                  ? <><strong>Dia bloqueado</strong>{excecoesDesc.get(diaStr) ? ` — ${excecoesDesc.get(diaStr)}` : ''}</>
                  : <><strong>Profissional não atende neste dia da semana</strong></>
                : <>
                    <strong>Horários bloqueados:</strong>{' '}
                    {faixasBloqueadasDia.map(f => `${f.hora_inicio}–${f.hora_fim}${f.motivo ? ` (${f.motivo})` : ''}`).join(' · ')}
                  </>}
            </span>
            <button
              onClick={() => setBloqueioModalOpen(true)}
              style={{ background: 'none', border: 'none', color: 'var(--cor-primaria)', fontSize: 12, fontWeight: 600, cursor: 'pointer', padding: 0 }}
            >
              Gerenciar
            </button>
          </div>
        )}

        {/* Grade de horários */}
        {horasDia.map((slot, slotIdx) => {
          // Linha de encerramento: só marca o horário de fim configurado do profissional,
          // não é clicável (não há tempo hábil pra iniciar atendimento ali)
          if (slot.isFim) {
            return (
              <div
                key={`${slot.h}:${slot.m}-fim`}
                style={{
                  display: 'flex',
                  minHeight: 22,
                  borderTop: '1px solid var(--borda-media)',
                  cursor: 'default',
                }}
              >
                <div style={{
                  width: 62, flexShrink: 0,
                  display: 'flex', alignItems: 'flex-start', justifyContent: 'flex-end',
                  paddingRight: 10, paddingTop: 2,
                  fontSize: 11, fontWeight: 700,
                  color: 'var(--texto-terciario)',
                  borderRight: '0.5px solid var(--borda-suave)',
                }}>
                  {slot.label}
                </div>
                <div style={{
                  flex: 1, paddingLeft: 10, paddingTop: 2,
                  fontSize: 10, color: 'var(--texto-terciario)', fontStyle: 'italic',
                }}>
                  Encerramento do expediente
                </div>
              </div>
            )
          }

          const slotMin   = slot.h * 60 + slot.m
          const isAtual   = isToday(selectedDay) && minutoAtual >= slotMin && minutoAtual < slotMin + slot.dur
          const isPrimeiraDaHora = slotIdx === 0 || horasDia[slotIdx - 1].h !== slot.h
          const slotDt    = setMinutes(setHours(selectedDay, slot.h), slot.m)
          const isPast    = slotDt < agora && !isAtual
          const ags       = agsHojeGradeParsed
            .filter(({ ini }) => ini.getHours() === slot.h && ini.getMinutes() === slot.m)
            .map(({ ag }) => ag)
          // slot coberto por agendamento que começou antes
          const isOccupied = agsHojeGradeParsed.some(({ ini, fim }) => slotDt >= ini && slotDt < fim)
          // slot dentro de um período de pausa cadastrado pro profissional filtrado — mostra o
          // rótulo mesmo em horário já passado (ex.: hoje às 10h, pausa cadastrada 08:30-15:30
          // ainda deve aparecer marcada das 08:30 em diante, não só a partir da hora atual)
          const pausa   = pausaDoSlot(selectedDay, slotMin, slot.dur)
          const bloqueioFaixa  = bloqueioDoSlot(selectedDay, slotMin, slot.dur)
          const bloqueadoManual = (diaBloqueadoInteiro || !!bloqueioFaixa) && !isOccupied
          const bloqueadoPausa = (!!pausa && !isOccupied) || bloqueadoManual
          const rotuloBloqueio = diaBloqueadoInteiro
            ? temExcecaoEspecifica
              ? `Dia bloqueado${excecoesDesc.get(diaStr) ? ` — ${excecoesDesc.get(diaStr)}` : ''}`
              : 'Profissional não atende neste dia da semana'
            : bloqueioFaixa
            ? `Bloqueado${bloqueioFaixa.motivo ? ` — ${bloqueioFaixa.motivo}` : ''} (${bloqueioFaixa.hora_inicio}-${bloqueioFaixa.hora_fim})`
            : null

          return (
            <div
              key={`${slot.h}:${slot.m}`}
              onClick={() => !isPast && !isOccupied && !bloqueadoPausa && abrirNovo(selectedDay, slot)}
              style={{
                display: 'flex',
                minHeight: SLOT_H,
                borderBottom: `0.5px solid ${isPrimeiraDaHora ? 'var(--borda-suave)' : 'rgba(0,0,0,0.03)'}`,
                background: isAtual
                  ? 'rgba(15,110,86,0.04)'
                  : bloqueadoPausa
                  ? 'rgba(0,0,0,0.09)'
                  : isPast
                  ? 'rgba(0,0,0,0.012)'
                  : isOccupied && ags.length === 0
                  ? 'repeating-linear-gradient(45deg, transparent, transparent 4px, rgba(0,0,0,0.025) 4px, rgba(0,0,0,0.025) 8px)'
                  : undefined,
                cursor: isPast || isOccupied || bloqueadoPausa ? 'default' : 'pointer',
                opacity: isPast && !isOccupied ? 0.45 : 1,
              }}
              title={bloqueadoManual ? (rotuloBloqueio ?? undefined) : bloqueadoPausa ? `Bloqueado — pausa${pausa?.descricao ? `: ${pausa.descricao}` : ''} (${pausa!.hora_inicio}-${pausa!.hora_fim})` : undefined}
            >
              {/* Coluna hora */}
              <div style={{
                width: 62, flexShrink: 0,
                display: 'flex', alignItems: 'flex-start', justifyContent: 'flex-end',
                paddingRight: 10, paddingTop: 6,
                fontSize: isPrimeiraDaHora ? 13 : 11,
                fontWeight: isPrimeiraDaHora ? 700 : 500,
                color: isAtual
                  ? 'var(--cor-primaria)'
                  : isPrimeiraDaHora
                  ? 'var(--texto-principal)'
                  : 'var(--texto-secundario)',
                borderRight: `0.5px solid ${isAtual ? 'var(--cor-primaria)' : 'var(--borda-suave)'}`,
              }}>
                {slot.label}
              </div>

              {/* Área de agendamentos */}
              <div style={{ flex: 1, padding: ags.length ? '4px 10px' : '0 10px', position: 'relative' }}>
                {bloqueadoPausa && ags.length === 0 && (
                  <div style={{
                    display: 'flex', alignItems: 'center', height: '100%',
                    fontSize: 11, fontWeight: 600, color: 'var(--texto-secundario)', fontStyle: 'italic',
                  }}>
                    {bloqueadoManual ? rotuloBloqueio : <>Pausa{pausa?.descricao ? ` — ${pausa.descricao}` : ''}</>}
                  </div>
                )}
                {ags.map(ag => {
                  const dur         = durMinutes(ag)
                  const statusColor = STATUS_COLOR[ag.status] ?? '#378ADD'
                  const tipoColor   = ag.tipo_cor ?? statusColor
                  return (
                    <div
                      key={ag.id}
                      onClick={e => abrirEditar(ag, e)}
                      title={criadorTooltip(ag)}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 12,
                        background: statusColor + '12',
                        border: `0.5px solid ${statusColor}35`,
                        borderLeft: `3px solid ${statusColor}`,
                        borderRadius: 7,
                        padding: '7px 12px',
                        marginBottom: 3,
                        cursor: 'pointer',
                        transition: 'background 0.12s',
                      }}
                      onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = statusColor + '22' }}
                      onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = statusColor + '12' }}
                    >
                      {/* Hora */}
                      <div style={{
                        fontSize: 12, fontWeight: 700, color: statusColor,
                        width: 38, flexShrink: 0,
                      }}>
                        {format(parseISO(ag.data_hora_inicio), 'HH:mm')}
                      </div>

                      {/* Paciente + info */}
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                          <span style={{
                            fontWeight: 600, fontSize: 13,
                            color: 'var(--texto-principal)',
                            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                          }}>
                            {ag.paciente_nome}
                          </span>
                          {ag.tipo_descricao && (
                            <span style={{
                              display: 'inline-flex', alignItems: 'center',
                              fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.03em',
                              color: tipoColor, background: tipoColor + '18',
                              border: `0.5px solid ${tipoColor}45`,
                              padding: '2px 8px', borderRadius: 20,
                              flexShrink: 0, lineHeight: 1.3,
                            }}>
                              {ag.tipo_descricao}
                            </span>
                          )}
                          <span style={{ fontSize: 11, color: 'var(--texto-terciario)', flexShrink: 0, whiteSpace: 'nowrap' }}>
                            {ag.profissional_nome} · {dur}min
                          </span>
                        </div>
                        {(ag.observacao || ag.created_by) && (
                          <div style={{
                            fontSize: 11, color: 'var(--texto-terciario)', marginTop: 2,
                            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                          }}
                            title={ag.observacao ?? undefined}
                          >
                            {ag.observacao && <span style={{ fontStyle: 'italic' }}>{ag.observacao}</span>}
                            {ag.observacao && ag.created_by && ' '}
                            {ag.created_by && (
                              <span style={{ opacity: 0.6 }}>— por {criadorPrimeiroNome(ag)}</span>
                            )}
                          </div>
                        )}
                      </div>

                      {/* Telefone */}
                      {ag.paciente_celular && (
                        <div style={{
                          fontSize: 11, color: 'var(--texto-terciario)',
                          flexShrink: 0, display: 'flex', alignItems: 'center', gap: 3,
                        }}>
                          {ag.paciente_celular}
                        </div>
                      )}

                      {/* Categoria */}
                      {ag.categoria_descricao && (
                        <div style={{
                          fontSize: 11, fontWeight: 500,
                          color: 'var(--texto-secundario)',
                          background: 'var(--bg-hover)',
                          padding: '2px 9px', borderRadius: 20,
                          flexShrink: 0,
                        }}>
                          {ag.categoria_descricao}
                        </div>
                      )}

                      {/* Chegada do paciente */}
                      {isToday(parseISO(ag.data_hora_inicio)) && (ag.status === 'AGENDADO' || ag.status === 'CONFIRMADO' || ag.status === 'AGUARDANDO') && (
                        <button
                          onClick={e => {
                            if (ag.status === 'AGUARDANDO') {
                              marcarChegada(ag, e)
                            } else {
                              abrirModalPaciente(ag, e, true)
                            }
                          }}
                          title={ag.status === 'AGUARDANDO' && ag.horario_chegada
                            ? `Chegou às ${format(parseISO(ag.horario_chegada), 'HH:mm')} — clique para desfazer`
                            : 'Marcar chegada do paciente'}
                          style={{
                            flexShrink: 0,
                            display: 'flex', alignItems: 'center', gap: 4,
                            padding: '3px 9px', borderRadius: 20,
                            border: ag.status === 'AGUARDANDO'
                              ? '1px solid #EF9F27'
                              : '1px solid var(--borda-media)',
                            background: ag.status === 'AGUARDANDO' ? '#EF9F2720' : 'transparent',
                            color: ag.status === 'AGUARDANDO' ? '#EF9F27' : 'var(--texto-terciario)',
                            fontSize: 11, fontWeight: 600,
                            cursor: 'pointer',
                          }}
                        >
                          <UserCheck size={12} />
                          {ag.status === 'AGUARDANDO'
                            ? ag.horario_chegada
                              ? `${format(parseISO(ag.horario_chegada), 'HH:mm')} · ${formatarTempoEspera(ag.horario_chegada)}`
                              : 'Aguardando'
                            : 'Chegou?'}
                        </button>
                      )}

                      {/* Exame já pago no dia — pode marcar atendido direto, sem passar pela Sala de Espera */}
                      {ag.tipo_eh_exame && ag.status_recebimento === 'PAGO'
                        && ag.status !== 'ATENDIDO' && ag.status !== 'CANCELADO' && ag.status !== 'FALTOU'
                        && isToday(parseISO(ag.data_hora_inicio)) && (
                        <button
                          onClick={e => pedirConfirmacaoAtendido(ag, e)}
                          title="Marcar exame como atendido"
                          style={{
                            flexShrink: 0,
                            display: 'flex', alignItems: 'center', gap: 4,
                            padding: '3px 9px', borderRadius: 20,
                            border: '1px solid #22C55E',
                            background: '#22C55E20',
                            color: '#22C55E',
                            fontSize: 11, fontWeight: 600,
                            cursor: 'pointer',
                          }}
                        >
                          <CheckCircle2 size={12} />
                          Marcar atendido
                        </button>
                      )}

                      {/* Status badge */}
                      {ag.status !== 'AGUARDANDO' && (
                        <div style={{
                          fontSize: 11, fontWeight: 600, color: statusColor,
                          background: statusColor + '18',
                          padding: '2px 9px', borderRadius: 20,
                          flexShrink: 0,
                        }}>
                          {STATUS_LABEL[ag.status]}
                        </div>
                      )}
                    </div>
                  )
                })}

                {/* Hint slot vazio */}
                {ags.length === 0 && !isOccupied && (
                  <div style={{
                    position: 'absolute', inset: 0,
                    display: 'flex', alignItems: 'center', paddingLeft: 10,
                    opacity: 0, transition: 'opacity 0.15s',
                    fontSize: 11, color: 'var(--cor-primaria)',
                    pointerEvents: 'none',
                  }}
                  className="slot-hint"
                  >
                    <Plus size={11} style={{ marginRight: 3 }} /> agendar
                  </div>
                )}
              </div>
            </div>
          )
        })}

        {/* Encaixes do dia — têm hora início/fim normais (§50.2), mas ignoram conflito/
            disponibilidade do profissional, por isso ficam fora da grade, numa lista própria
            no final da agenda. Ver novos/68_agendamento_encaixe.sql */}
        {agsHojeEncaixes.length > 0 && (
          <div style={{ borderTop: '2px solid var(--borda-media)', marginTop: 4 }}>
            <div style={{ padding: '12px 16px 6px', display: 'flex', alignItems: 'center', gap: 7 }}>
              <Zap size={13} style={{ color: '#F59E0B' }} />
              <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--texto-principal)', textTransform: 'uppercase', letterSpacing: '.04em' }}>
                Encaixes
              </span>
              <span style={{
                fontSize: 11, fontWeight: 600, color: 'var(--texto-terciario)',
                background: 'var(--bg-hover)', padding: '1px 9px', borderRadius: 20,
              }}>
                {agsHojeEncaixes.length}
              </span>
            </div>

            <div style={{ padding: '2px 16px 14px', display: 'flex', flexDirection: 'column', gap: 6 }}>
              {agsHojeEncaixes.map(ag => {
                const tipoColor = ag.tipo_cor ?? '#F59E0B'
                const horaIni = format(parseISO(ag.data_hora_inicio), 'HH:mm')
                const horaFim = format(parseISO(ag.data_hora_fim), 'HH:mm')
                return (
                  <div
                    key={ag.id}
                    onClick={e => abrirEditar(ag, e)}
                    title={criadorTooltip(ag)}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 10,
                      background: '#F59E0B0C',
                      border: '1px dashed #F59E0B55',
                      borderRadius: 7,
                      padding: '7px 12px',
                      cursor: 'pointer',
                      transition: 'background 0.12s',
                    }}
                    onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = '#F59E0B1A' }}
                    onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = '#F59E0B0C' }}
                  >
                    <div style={{
                      fontSize: 11.5, fontWeight: 700, color: '#F59E0B',
                      background: '#F59E0B1E', borderRadius: 20,
                      padding: '4px 2px', width: 56, textAlign: 'center', flexShrink: 0,
                    }}>
                      {horaIni}
                      <div style={{ fontSize: 9.5, fontWeight: 600, opacity: 0.8 }}>{horaFim}</div>
                    </div>

                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                        <span style={{
                          fontWeight: 600, fontSize: 13, color: 'var(--texto-principal)',
                          whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                        }}>
                          {ag.paciente_nome}
                        </span>
                        {ag.tipo_descricao && (
                          <span style={{
                            display: 'inline-flex', alignItems: 'center',
                            fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.03em',
                            color: tipoColor, background: tipoColor + '18',
                            border: `0.5px solid ${tipoColor}45`,
                            padding: '2px 8px', borderRadius: 20,
                            flexShrink: 0, lineHeight: 1.3,
                          }}>
                            {ag.tipo_descricao}
                          </span>
                        )}
                        {!profFiltro && (
                          <span style={{ fontSize: 11, color: 'var(--texto-terciario)', flexShrink: 0, whiteSpace: 'nowrap' }}>
                            {ag.profissional_nome}
                          </span>
                        )}
                      </div>
                      {(ag.observacao || ag.created_by) && (
                        <div style={{
                          fontSize: 11, color: 'var(--texto-terciario)', marginTop: 2,
                          whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                        }}
                          title={ag.observacao ?? undefined}
                        >
                          {ag.observacao && <span style={{ fontStyle: 'italic' }}>{ag.observacao}</span>}
                          {ag.observacao && ag.created_by && ' '}
                          {ag.created_by && (
                            <span style={{ opacity: 0.6 }}>— por {criadorPrimeiroNome(ag)}</span>
                          )}
                        </div>
                      )}
                      {ag.encaixe_motivo && (
                        <div
                          title={ag.encaixe_motivo}
                          style={{
                            fontSize: 11, color: '#F59E0B', fontStyle: 'italic', marginTop: 2,
                            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                          }}
                        >
                          {ag.encaixe_motivo}
                        </div>
                      )}
                    </div>

                    {/* Telefone */}
                    {ag.paciente_celular && (
                      <div style={{
                        fontSize: 11, color: 'var(--texto-terciario)',
                        flexShrink: 0, display: 'flex', alignItems: 'center', gap: 3,
                      }}>
                        {ag.paciente_celular}
                      </div>
                    )}

                    {/* Categoria */}
                    {ag.categoria_descricao && (
                      <div style={{
                        fontSize: 11, fontWeight: 500,
                        color: 'var(--texto-secundario)',
                        background: 'var(--bg-hover)',
                        padding: '2px 9px', borderRadius: 20,
                        flexShrink: 0,
                      }}>
                        {ag.categoria_descricao}
                      </div>
                    )}

                    {/* Chegada do paciente */}
                    {isToday(parseISO(ag.data_hora_inicio)) && (ag.status === 'AGENDADO' || ag.status === 'CONFIRMADO' || ag.status === 'AGUARDANDO') && (
                      <button
                        onClick={e => {
                          if (ag.status === 'AGUARDANDO') {
                            marcarChegada(ag, e)
                          } else {
                            abrirModalPaciente(ag, e, true)
                          }
                        }}
                        title={ag.status === 'AGUARDANDO' && ag.horario_chegada
                          ? `Chegou às ${format(parseISO(ag.horario_chegada), 'HH:mm')} — clique para desfazer`
                          : 'Marcar chegada do paciente'}
                        style={{
                          flexShrink: 0,
                          display: 'flex', alignItems: 'center', gap: 4,
                          padding: '3px 9px', borderRadius: 20,
                          border: ag.status === 'AGUARDANDO'
                            ? '1px solid #EF9F27'
                            : '1px solid var(--borda-media)',
                          background: ag.status === 'AGUARDANDO' ? '#EF9F2720' : 'transparent',
                          color: ag.status === 'AGUARDANDO' ? '#EF9F27' : 'var(--texto-terciario)',
                          fontSize: 11, fontWeight: 600,
                          cursor: 'pointer',
                        }}
                      >
                        <UserCheck size={12} />
                        {ag.status === 'AGUARDANDO'
                          ? ag.horario_chegada
                            ? `${format(parseISO(ag.horario_chegada), 'HH:mm')} · ${formatarTempoEspera(ag.horario_chegada)}`
                            : 'Aguardando'
                          : 'Chegou?'}
                      </button>
                    )}

                    {/* Exame já pago no dia — pode marcar atendido direto, sem passar pela Sala de Espera */}
                    {ag.tipo_eh_exame && ag.status_recebimento === 'PAGO'
                      && ag.status !== 'ATENDIDO' && ag.status !== 'CANCELADO' && ag.status !== 'FALTOU'
                      && isToday(parseISO(ag.data_hora_inicio)) && (
                      <button
                        onClick={e => pedirConfirmacaoAtendido(ag, e)}
                        title="Marcar exame como atendido"
                        style={{
                          flexShrink: 0,
                          display: 'flex', alignItems: 'center', gap: 4,
                          padding: '3px 9px', borderRadius: 20,
                          border: '1px solid #22C55E',
                          background: '#22C55E20',
                          color: '#22C55E',
                          fontSize: 11, fontWeight: 600,
                          cursor: 'pointer',
                        }}
                      >
                        <CheckCircle2 size={12} />
                        Marcar atendido
                      </button>
                    )}

                    {/* Status badge */}
                    {ag.status !== 'AGUARDANDO' && (
                      <div style={{
                        fontSize: 11, fontWeight: 600, color: STATUS_COLOR[ag.status] ?? '#378ADD',
                        background: (STATUS_COLOR[ag.status] ?? '#378ADD') + '18',
                        padding: '2px 9px', borderRadius: 20, flexShrink: 0,
                      }}>
                        {STATUS_LABEL[ag.status]}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>
    )
  }

  // ── Visão Semana ─────────────────────────────────────────────
  function renderSemana() {
    const dias = eachDayOfInterval({ start: periodo.ini, end: periodo.fim })
    // Agrupa os agendamentos por dia+horário uma única vez (O(M)) em vez de refiltrar
    // (com parseISO) o array inteiro de agendamentos pra cada combinação slot×dia da
    // grade (O(slots × dias × M)) — mesmo resultado, só muda como é calculado.
    const agsPorDiaHora = new Map<string, AgendamentoListItem[]>()
    for (const ag of agendamentos) {
      const ini = parseISO(ag.data_hora_inicio)
      const key = `${format(ini, 'yyyy-MM-dd')} ${ini.getHours()}:${ini.getMinutes()}`
      const lista = agsPorDiaHora.get(key)
      if (lista) lista.push(ag)
      else agsPorDiaHora.set(key, [ag])
    }
    return (
      <div style={{ overflow: 'auto', flex: 1 }}>
        <div style={{ display: 'grid', gridTemplateColumns: '58px repeat(7, 1fr)', minWidth: 700 }}>

          <div style={{ height: 48, borderBottom: '0.5px solid var(--borda-suave)' }} />
          {dias.map(dia => {
            const dataStr = format(dia, 'yyyy-MM-dd')
            const indisponível = diasIndisponíveis.has(dataStr)
            return (
            <div
              key={dia.toISOString()}
              style={{
                height: 48, borderBottom: '0.5px solid var(--borda-suave)',
                borderLeft: '0.5px solid var(--borda-suave)',
                display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
                cursor: indisponível ? 'not-allowed' : 'pointer',
                background: isToday(dia)
                  ? 'rgba(15,110,86,0.04)'
                  : indisponível
                  ? 'rgba(0,0,0,0.03)'
                  : undefined,
              }}
              onClick={() => { if (!indisponível) { setSelectedDay(dia); setView('dia') } }}
              title={indisponível ? 'Profissional não atende neste dia' : undefined}
            >
              <div style={{
                fontSize: 10, color: indisponível ? 'var(--texto-terciario)' : 'var(--texto-terciario)', textTransform: 'uppercase', fontWeight: 600, opacity: indisponível ? 0.45 : 1 }}>
                {format(dia, 'EEE', { locale: ptBR })}
              </div>
              <div style={{
                fontSize: 18, fontWeight: isToday(dia) ? 700 : 400,
                color: isToday(dia)
                  ? 'var(--cor-primaria)'
                  : indisponível
                  ? 'var(--texto-terciario)'
                  : 'var(--texto-principal)',
                width: 30, height: 30, display: 'flex', alignItems: 'center', justifyContent: 'center',
                borderRadius: '50%',
                background: isToday(dia)
                  ? 'var(--cor-primaria-light)'
                  : indisponível
                  ? 'rgba(0,0,0,0.08)'
                  : undefined,
                opacity: indisponível ? 0.5 : 1,
              }}>
                {format(dia, 'd')}
              </div>
            </div>
            )
          })}

          {horasSemana.map((slot, slotIdx) => {
            const isPrimeiraDaHora = slotIdx === 0 || horasSemana[slotIdx - 1].h !== slot.h

            if (slot.isFim) {
              return (
                <Fragment key={`${slot.h}:${slot.m}-fim`}>
                  <div
                    style={{
                      height: 22,
                      borderTop: '1px solid var(--borda-media)',
                      display: 'flex', alignItems: 'flex-start', justifyContent: 'flex-end',
                      paddingRight: 8, paddingTop: 2,
                      fontSize: 10, fontWeight: 700,
                      color: 'var(--texto-terciario)',
                    }}
                  >
                    {slot.label}
                  </div>
                  {dias.map(dia => (
                    <div
                      key={`${dia.toISOString()}-fim`}
                      style={{ height: 22, borderTop: '1px solid var(--borda-media)', borderLeft: '0.5px solid var(--borda-suave)', cursor: 'default' }}
                    />
                  ))}
                </Fragment>
              )
            }

            return (
            <Fragment key={`${slot.h}:${slot.m}`}>
              <div
                style={{
                  height: SLOT_H,
                  borderBottom: isPrimeiraDaHora ? '0.5px solid var(--borda-suave)' : 'none',
                  display: 'flex', alignItems: 'flex-start', justifyContent: 'flex-end',
                  paddingRight: 8, paddingTop: 4,
                  fontSize: isPrimeiraDaHora ? 12 : 10,
                  fontWeight: isPrimeiraDaHora ? 700 : 500,
                  color: isPrimeiraDaHora ? 'var(--texto-principal)' : 'var(--texto-secundario)',
                }}
              >
                {slot.label}
              </div>

              {dias.map(dia => {
                const dataStr = format(dia, 'yyyy-MM-dd')
                const indisponível = diasIndisponíveis.has(dataStr)
                const ags = agsPorDiaHora.get(`${dataStr} ${slot.h}:${slot.m}`) ?? []
                const proxSlot   = horasSemana[slotIdx + 1]
                const slotDurMin = proxSlot ? (proxSlot.h * 60 + proxSlot.m) - (slot.h * 60 + slot.m) : 30
                const pausa      = ags.length === 0 ? pausaDoSlot(dia, slot.h * 60 + slot.m, slotDurMin) : null
                const bloqueioFaixa  = ags.length === 0 ? bloqueioDoSlot(dia, slot.h * 60 + slot.m, slotDurMin) : null
                const bloqueadoPausa = !indisponível && (!!pausa || !!bloqueioFaixa)
                return (
                  <div
                    key={`${dia.toISOString()}-${slot.label}`}
                    style={{
                      height: SLOT_H,
                      borderLeft: '0.5px solid var(--borda-suave)',
                      borderBottom: isPrimeiraDaHora ? '0.5px solid var(--borda-suave)' : '0.5px solid rgba(0,0,0,0.03)',
                      position: 'relative',
                      cursor: indisponível || bloqueadoPausa ? 'not-allowed' : 'pointer',
                      background: isToday(dia)
                        ? 'rgba(15,110,86,0.02)'
                        : indisponível
                        ? 'rgba(239, 68, 68, 0.03)'
                        : bloqueadoPausa
                        ? 'rgba(0,0,0,0.09)'
                        : undefined,
                      opacity: indisponível ? 0.6 : 1,
                    }}
                    onClick={() => !indisponível && !bloqueadoPausa && abrirNovo(dia, slot)}
                    title={
                      indisponível ? 'Profissional não atende neste dia'
                      : bloqueioFaixa ? `Bloqueado${bloqueioFaixa.motivo ? ` — ${bloqueioFaixa.motivo}` : ''} (${bloqueioFaixa.hora_inicio}-${bloqueioFaixa.hora_fim})`
                      : bloqueadoPausa ? `Bloqueado — pausa${pausa?.descricao ? `: ${pausa.descricao}` : ''} (${pausa!.hora_inicio}-${pausa!.hora_fim})`
                      : undefined
                    }
                  >
                    {ags.map((ag, agIdx) => {
                      const dur         = durMinutes(ag)
                      const statusColor = STATUS_COLOR[ag.status] ?? '#378ADD'
                      // Mais de 1 agendamento no mesmo dia+horário (ex.: HOLTER e MAPA marcados
                      // juntos): empilha um embaixo do outro (altura dividida pela quantidade),
                      // em vez de só 1 ocupando o slot inteiro e os outros ficando por baixo
                      // escondidos/sobrepostos.
                      const fatia  = SLOT_H / ags.length
                      const height = ags.length > 1 ? Math.max(fatia - 2, 16) : Math.max((dur / 30) * SLOT_H - 2, SLOT_H - 2)
                      const top    = ags.length > 1 ? 2 + agIdx * fatia : 2
                      return (
                        <div
                          key={ag.id}
                          onClick={e => abrirEditar(ag, e)}
                          title={criadorTooltip(ag)}
                          style={{
                            position: 'absolute', left: 2, right: 2, top,
                            height, zIndex: 2,
                            background: statusColor + '20',
                            borderLeft: ag.eh_encaixe ? '3px dashed #F59E0B' : `3px solid ${statusColor}`,
                            borderRadius: 4,
                            padding: '2px 6px',
                            overflow: 'hidden',
                            cursor: 'pointer',
                          }}
                        >
                          <div style={{ fontSize: 11, fontWeight: 600, color: statusColor, lineHeight: 1.2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {ag.paciente_nome}
                          </div>
                          {dur >= 30 && ags.length === 1 && (
                            <div style={{ fontSize: 10, color: 'var(--texto-terciario)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {ag.tipo_descricao ?? STATUS_LABEL[ag.status]}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )
              })}
            </Fragment>
          )})}
        </div>
      </div>
    )
  }

  // ── Visão Mês ────────────────────────────────────────────────
  function renderMes() {
    const primeiroDia = startOfMonth(refDate)
    const gradeInicio = startOfWeek(primeiroDia, { weekStartsOn: 0 })
    const gradeFim    = endOfWeek(endOfMonth(refDate), { weekStartsOn: 0 })
    const semanas: Date[][] = []
    let semana: Date[] = []

    eachDayOfInterval({ start: gradeInicio, end: gradeFim }).forEach(dia => {
      semana.push(dia)
      if (semana.length === 7) { semanas.push(semana); semana = [] }
    })

    return (
      <div style={{ flex: 1, overflow: 'auto' }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', borderBottom: '0.5px solid var(--borda-suave)' }}>
          {['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'].map(d => (
            <div key={d} style={{ padding: '8px 4px', textAlign: 'center', fontSize: 11, fontWeight: 600, color: 'var(--texto-terciario)', textTransform: 'uppercase' }}>
              {d}
            </div>
          ))}
        </div>
        {semanas.map((sem, si) => (
          <div key={si} style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)' }}>
            {sem.map(dia => {
              const ags      = agendamentos.filter(ag => isSameDay(parseISO(ag.data_hora_inicio), dia))
              const mesAtual = dia.getMonth() === refDate.getMonth()
              const dataStr  = format(dia, 'yyyy-MM-dd')
              const indisponível = diasIndisponíveis.has(dataStr)
              return (
                <div
                  key={dia.toISOString()}
                  style={{
                    minHeight: 90,
                    border: '0.5px solid var(--borda-suave)',
                    padding: '4px 6px',
                    opacity: mesAtual ? 1 : 0.35,
                    cursor: indisponível ? 'not-allowed' : 'pointer',
                    background: isToday(dia)
                      ? 'rgba(15,110,86,0.03)'
                      : indisponível && mesAtual
                      ? 'rgba(0,0,0,0.03)'
                      : undefined,
                  }}
                  onClick={() => { if (!indisponível) { setSelectedDay(dia); setView('dia') } }}
                  title={indisponível && mesAtual ? 'Profissional não atende neste dia' : undefined}
                >
                  <div style={{
                    fontSize: 12, fontWeight: isToday(dia) ? 700 : 400,
                    color: isToday(dia)
                      ? 'var(--cor-primaria)'
                      : indisponível && mesAtual
                      ? 'var(--texto-terciario)'
                      : 'var(--texto-secundario)',
                    width: 22, height: 22, display: 'flex', alignItems: 'center', justifyContent: 'center',
                    borderRadius: '50%',
                    background: isToday(dia)
                      ? 'var(--cor-primaria-light)'
                      : indisponível && mesAtual
                      ? 'rgba(0,0,0,0.08)'
                      : undefined,
                    opacity: indisponível && mesAtual ? 0.5 : 1,
                    marginBottom: 4,
                  }}>
                    {format(dia, 'd')}
                  </div>
                  {ags.slice(0, 3).map(ag => {
                    const statusColor = STATUS_COLOR[ag.status] ?? '#378ADD'
                    return (
                      <div
                        key={ag.id}
                        onClick={e => abrirEditar(ag, e)}
                        title={criadorTooltip(ag)}
                        style={{
                          fontSize: 11, fontWeight: 500,
                          background: statusColor + '20',
                          borderLeft: ag.eh_encaixe ? '2px dashed #F59E0B' : `2px solid ${statusColor}`,
                          borderRadius: 3,
                          padding: '1px 5px',
                          marginBottom: 2,
                          whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                          color: 'var(--texto-principal)',
                        }}
                      >
                        {format(parseISO(ag.data_hora_inicio), 'HH:mm')} {ag.paciente_nome}
                      </div>
                    )
                  })}
                  {ags.length > 3 && (
                    <div style={{ fontSize: 10, color: 'var(--texto-terciario)', paddingLeft: 4 }}>
                      +{ags.length - 3} mais
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        ))}
      </div>
    )
  }

  // ── Visão Confirmar Agendamento ──────────────────────────────
  function renderConfirmar() {
    // Independente do filtro de data (dia/semana/mês) selecionado: sempre
    // todos os agendamentos AGENDADO de hoje em diante (ver carregarConfirmar).
    if (agsConfirmar.length === 0) {
      return (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--texto-terciario)', fontSize: 14 }}>
          Nenhum agendamento para confirmar
        </div>
      )
    }

    // Agrupar por dia
    const porDia = new Map<string, AgendamentoListItem[]>()
    for (const ag of agsConfirmar) {
      const key = format(parseISO(ag.data_hora_inicio), 'yyyy-MM-dd')
      if (!porDia.has(key)) porDia.set(key, [])
      porDia.get(key)!.push(ag)
    }

    return (
      <div style={{ flex: 1, overflow: 'auto' }}>
        {Array.from(porDia.entries()).map(([key, ags]) => (
          <div key={key}>
            <div style={{ padding: '10px 16px 6px', fontSize: 11, fontWeight: 700, color: 'var(--texto-terciario)', textTransform: 'uppercase', letterSpacing: '.05em', background: 'var(--bg-page)', borderBottom: '0.5px solid var(--borda-suave)' }}>
              {format(parseISO(key), "EEEE, d 'de' MMMM 'de' yyyy", { locale: ptBR })}
            </div>
            {ags.map(ag => {
              const dur         = durMinutes(ag)
              const statusColor = STATUS_COLOR[ag.status] ?? '#378ADD'
              const tipoColor   = ag.tipo_cor ?? statusColor
              return (
                <div
                  key={ag.id}
                  onClick={e => abrirEditar(ag, e)}
                  title={criadorTooltip(ag)}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 12,
                    background: statusColor + '12',
                    border: `0.5px solid ${statusColor}35`,
                    borderLeft: ag.eh_encaixe ? '3px dashed #F59E0B' : `3px solid ${statusColor}`,
                    borderRadius: 7,
                    padding: '8px 12px',
                    marginBottom: 4,
                    marginLeft: 12,
                    marginRight: 12,
                    marginTop: 8,
                    cursor: 'pointer',
                    transition: 'background 0.12s',
                  }}
                  onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = statusColor + '22' }}
                  onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = statusColor + '12' }}
                >
                  {/* Hora */}
                  <div style={{
                    fontSize: 12, fontWeight: 700, color: statusColor,
                    width: 38, flexShrink: 0,
                  }}>
                    {format(parseISO(ag.data_hora_inicio), 'HH:mm')}
                  </div>

                  {/* Paciente + info */}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{
                      fontWeight: 600, fontSize: 13,
                      color: 'var(--texto-principal)',
                      whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                    }}>
                      {ag.paciente_nome}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--texto-terciario)', marginTop: 1, display: 'flex', alignItems: 'center', gap: 4 }}>
                      {ag.tipo_descricao && (
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                          <span style={{ width: 7, height: 7, borderRadius: 2, background: tipoColor, flexShrink: 0, display: 'inline-block' }} />
                          {ag.tipo_descricao}
                        </span>
                      )}
                      {ag.tipo_descricao && <span>·</span>}
                      <span>{ag.profissional_nome}</span>
                      <span>·</span>
                      <span>{dur}min</span>
                    </div>
                  </div>

                  {/* Observação + quem agendou */}
                  {(ag.observacao || ag.created_by) && (
                    <div style={{
                      fontSize: 11, color: 'var(--texto-terciario)',
                      maxWidth: 220, whiteSpace: 'nowrap', overflow: 'hidden',
                      textOverflow: 'ellipsis', flexShrink: 1,
                    }}
                      title={ag.observacao ?? undefined}
                    >
                      {ag.observacao && <span style={{ fontStyle: 'italic' }}>{ag.observacao}</span>}
                      {ag.observacao && ag.created_by && ' '}
                      {ag.created_by && (
                        <span style={{ opacity: 0.6 }}>— por {criadorPrimeiroNome(ag)}</span>
                      )}
                    </div>
                  )}

                  {/* Telefone */}
                  {ag.paciente_celular && (
                    <div style={{
                      fontSize: 11, color: 'var(--texto-terciario)',
                      flexShrink: 0, display: 'flex', alignItems: 'center', gap: 3,
                    }}>
                      {ag.paciente_celular}
                    </div>
                  )}

                  {/* Categoria */}
                  {ag.categoria_descricao && (
                    <div style={{
                      fontSize: 11, fontWeight: 500,
                      color: 'var(--texto-secundario)',
                      background: 'var(--bg-hover)',
                      padding: '2px 9px', borderRadius: 20,
                      flexShrink: 0,
                    }}>
                      {ag.categoria_descricao}
                    </div>
                  )}

                  {/* Botões de ação */}
                  {ag.status === 'AGENDADO' && (
                    <div style={{ display: 'flex', gap: 6, flexShrink: 0 }} onClick={e => e.stopPropagation()}>
                      <button
                        onClick={e => cancelarAgendamento(ag, e)}
                        style={{
                          display: 'flex', alignItems: 'center', gap: 4,
                          padding: '4px 10px', borderRadius: 20,
                          border: '1px solid #888780',
                          background: 'transparent',
                          color: '#888780',
                          fontSize: 11, fontWeight: 600,
                          cursor: 'pointer',
                          transition: 'opacity 0.2s',
                        }}
                        onMouseEnter={e => { (e.currentTarget as HTMLElement).style.opacity = '0.8' }}
                        onMouseLeave={e => { (e.currentTarget as HTMLElement).style.opacity = '1' }}
                      >
                        Cancelar
                      </button>
                      <button
                        onClick={e => abrirNovoHorario(ag, e)}
                        style={{
                          display: 'flex', alignItems: 'center', gap: 4,
                          padding: '4px 10px', borderRadius: 20,
                          border: '1px solid var(--borda-media)',
                          background: 'transparent',
                          color: 'var(--texto-secundario)',
                          fontSize: 11, fontWeight: 600,
                          cursor: 'pointer',
                          transition: 'opacity 0.2s',
                        }}
                        onMouseEnter={e => { (e.currentTarget as HTMLElement).style.opacity = '0.8' }}
                        onMouseLeave={e => { (e.currentTarget as HTMLElement).style.opacity = '1' }}
                      >
                        Novo Horário
                      </button>
                      <button
                        onClick={e => confirmarAgendamento(ag, e)}
                        style={{
                          display: 'flex', alignItems: 'center', gap: 4,
                          padding: '4px 12px', borderRadius: 20,
                          border: 'none',
                          background: statusColor,
                          color: '#fff',
                          fontSize: 11, fontWeight: 600,
                          cursor: 'pointer',
                          transition: 'opacity 0.2s',
                        }}
                        onMouseEnter={e => { (e.currentTarget as HTMLElement).style.opacity = '0.9' }}
                        onMouseLeave={e => { (e.currentTarget as HTMLElement).style.opacity = '1' }}
                      >
                        Confirmar
                      </button>
                    </div>
                  )}

                  {/* Badge de encaixe */}
                  {ag.eh_encaixe && (
                    <div
                      title={ag.encaixe_motivo ?? undefined}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 3,
                        fontSize: 11, fontWeight: 600, color: '#F59E0B',
                        background: '#F59E0B18',
                        padding: '2px 9px', borderRadius: 20,
                        flexShrink: 0,
                      }}>
                      <Zap size={10} /> Encaixe
                    </div>
                  )}

                  {/* Status badge */}
                  {ag.status !== 'AGUARDANDO' && ag.status !== 'AGENDADO' && (
                    <div style={{
                      fontSize: 11, fontWeight: 600, color: statusColor,
                      background: statusColor + '18',
                      padding: '2px 9px', borderRadius: 20,
                      flexShrink: 0,
                    }}>
                      {STATUS_LABEL[ag.status]}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        ))}
      </div>
    )
  }

  // ── Visão Lista de Espera ────────────────────────────────────
  function renderLista() {
    // Mostrar apenas agendamentos confirmados do dia selecionado
    const agsEsperaDia = agendamentos
      .filter(ag =>
        isSameDay(parseISO(ag.data_hora_inicio), selectedDay) &&
        ag.status === 'CONFIRMADO'
      )
      .sort((a, b) =>
        new Date(a.data_hora_inicio).getTime() - new Date(b.data_hora_inicio).getTime()
      )

    if (agsEsperaDia.length === 0) {
      return (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--texto-terciario)', fontSize: 14 }}>
          Nenhum paciente em espera para {format(selectedDay, "d 'de' MMMM", { locale: ptBR })}
        </div>
      )
    }

    return (
      <div style={{ flex: 1, overflow: 'auto' }}>
        <div style={{ padding: '10px 16px 6px', fontSize: 11, fontWeight: 700, color: 'var(--texto-terciario)', textTransform: 'uppercase', letterSpacing: '.05em', background: 'var(--bg-page)', borderBottom: '0.5px solid var(--borda-suave)' }}>
          {format(selectedDay, "EEEE, d 'de' MMMM 'de' yyyy", { locale: ptBR })}
        </div>
        {agsEsperaDia.map(ag => {
          const dur         = durMinutes(ag)
          const statusColor = STATUS_COLOR[ag.status] ?? '#378ADD'
          const tipoColor   = ag.tipo_cor ?? statusColor
          return (
            <div
              key={ag.id}
              onClick={e => abrirEditar(ag, e)}
              title={criadorTooltip(ag)}
              style={{
                display: 'flex', alignItems: 'center', gap: 12,
                background: statusColor + '12',
                border: `0.5px solid ${statusColor}35`,
                borderLeft: ag.eh_encaixe ? '3px dashed #F59E0B' : `3px solid ${statusColor}`,
                borderRadius: 7,
                padding: '8px 12px',
                marginBottom: 4,
                marginLeft: 12,
                marginRight: 12,
                marginTop: 8,
                cursor: 'pointer',
                transition: 'background 0.12s',
              }}
              onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = statusColor + '22' }}
              onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = statusColor + '12' }}
            >
              {/* Hora */}
              <div style={{
                fontSize: 12, fontWeight: 700, color: statusColor,
                width: 38, flexShrink: 0,
              }}>
                {format(parseISO(ag.data_hora_inicio), 'HH:mm')}
              </div>

              {/* Paciente + info */}
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{
                  fontWeight: 600, fontSize: 13,
                  color: 'var(--texto-principal)',
                  whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                }}>
                  {ag.paciente_nome}
                </div>
                <div style={{ fontSize: 11, color: 'var(--texto-terciario)', marginTop: 1, display: 'flex', alignItems: 'center', gap: 4 }}>
                  {ag.tipo_descricao && (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                      <span style={{ width: 7, height: 7, borderRadius: 2, background: tipoColor, flexShrink: 0, display: 'inline-block' }} />
                      {ag.tipo_descricao}
                    </span>
                  )}
                  {ag.tipo_descricao && <span>·</span>}
                  <span>{ag.profissional_nome}</span>
                  <span>·</span>
                  <span>{dur}min</span>
                </div>
              </div>

              {/* Observação + quem agendou */}
              {(ag.observacao || ag.created_by) && (
                <div style={{
                  fontSize: 11, color: 'var(--texto-terciario)',
                  maxWidth: 220, whiteSpace: 'nowrap', overflow: 'hidden',
                  textOverflow: 'ellipsis', flexShrink: 1,
                }}
                  title={ag.observacao ?? undefined}
                >
                  {ag.observacao && <span style={{ fontStyle: 'italic' }}>{ag.observacao}</span>}
                  {ag.observacao && ag.created_by && ' '}
                  {ag.created_by && (
                    <span style={{ opacity: 0.6 }}>— por {criadorPrimeiroNome(ag)}</span>
                  )}
                </div>
              )}

              {/* Telefone */}
              {ag.paciente_celular && (
                <div style={{
                  fontSize: 11, color: 'var(--texto-terciario)',
                  flexShrink: 0, display: 'flex', alignItems: 'center', gap: 3,
                }}>
                  {ag.paciente_celular}
                </div>
              )}

              {/* Categoria */}
              {ag.categoria_descricao && (
                <div style={{
                  fontSize: 11, fontWeight: 500,
                  color: 'var(--texto-secundario)',
                  background: 'var(--bg-hover)',
                  padding: '2px 9px', borderRadius: 20,
                  flexShrink: 0,
                }}>
                  {ag.categoria_descricao}
                </div>
              )}

              {/* Chegada do paciente */}
              {isToday(parseISO(ag.data_hora_inicio)) && (ag.status === 'AGENDADO' || ag.status === 'CONFIRMADO' || ag.status === 'AGUARDANDO') && (
                <button
                  onClick={e => {
                    if (ag.status === 'AGUARDANDO') {
                      marcarChegada(ag, e)
                    } else {
                      abrirModalPaciente(ag, e, true)
                    }
                  }}
                  title={ag.status === 'AGUARDANDO' && ag.horario_chegada
                    ? `Chegou às ${format(parseISO(ag.horario_chegada), 'HH:mm')} — clique para desfazer`
                    : 'Marcar chegada do paciente'}
                  style={{
                    flexShrink: 0,
                    display: 'flex', alignItems: 'center', gap: 4,
                    padding: '3px 9px', borderRadius: 20,
                    border: ag.status === 'AGUARDANDO'
                      ? '1px solid #EF9F27'
                      : '1px solid var(--borda-media)',
                    background: ag.status === 'AGUARDANDO' ? '#EF9F2720' : 'transparent',
                    color: ag.status === 'AGUARDANDO' ? '#EF9F27' : 'var(--texto-terciario)',
                    fontSize: 11, fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  <UserCheck size={12} />
                  {ag.status === 'AGUARDANDO'
                    ? ag.horario_chegada
                      ? `${format(parseISO(ag.horario_chegada), 'HH:mm')} · ${formatarTempoEspera(ag.horario_chegada)}`
                      : 'Aguardando'
                    : 'Chegou?'}
                </button>
              )}

              {/* Exame já pago no dia — pode marcar atendido direto, sem passar pela Sala de Espera */}
              {ag.tipo_eh_exame && ag.status_recebimento === 'PAGO'
                && ag.status !== 'ATENDIDO' && ag.status !== 'CANCELADO' && ag.status !== 'FALTOU'
                && isToday(parseISO(ag.data_hora_inicio)) && (
                <button
                  onClick={e => pedirConfirmacaoAtendido(ag, e)}
                  title="Marcar exame como atendido"
                  style={{
                    flexShrink: 0,
                    display: 'flex', alignItems: 'center', gap: 4,
                    padding: '3px 9px', borderRadius: 20,
                    border: '1px solid #22C55E',
                    background: '#22C55E20',
                    color: '#22C55E',
                    fontSize: 11, fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  <CheckCircle2 size={12} />
                  Marcar atendido
                </button>
              )}

              {/* Badge de encaixe */}
              {ag.eh_encaixe && (
                <div
                  title={ag.encaixe_motivo ?? undefined}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 3,
                    fontSize: 11, fontWeight: 600, color: '#F59E0B',
                    background: '#F59E0B18',
                    padding: '2px 9px', borderRadius: 20,
                    flexShrink: 0,
                  }}>
                  <Zap size={10} /> Encaixe
                </div>
              )}

              {/* Status badge */}
              {ag.status !== 'AGUARDANDO' && (
                <div style={{
                  fontSize: 11, fontWeight: 600, color: statusColor,
                  background: statusColor + '18',
                  padding: '2px 9px', borderRadius: 20,
                  flexShrink: 0,
                }}>
                  {STATUS_LABEL[ag.status]}
                </div>
              )}
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <>
      <style>{`
        .slot-row:hover .slot-hint { opacity: 1 !important; }
        .slot-row:hover { background: rgba(15,110,86,0.02) !important; }
      `}</style>

      <div style={{ display: 'flex', flexDirection: 'column', height: 'calc(100vh - 56px)' }}>

        {/* Toolbar */}
        <div className="page-header" style={{ paddingBottom: 12, flexShrink: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Stethoscope size={18} style={{ color: 'var(--cor-primaria)' }} />
            <h1 className="page-title">Agenda</h1>
          </div>

          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            {/* Filtro profissional */}
            <select
              className="input-field"
              style={{ width: 280, fontSize: 12 }}
              value={profFiltro}
              onChange={e => setProfFiltro(Number(e.target.value))}
            >
              <option value={0}>Todos os profissionais</option>
              {profissionais.map(p => (
                <option key={p.id} value={p.id}>{p.nome}</option>
              ))}
            </select>

            {/* Navegação */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
              <button className="btn-ghost" style={{ padding: '6px 8px' }} onClick={navAnterior}>
                <ChevronLeft size={16} />
              </button>
              <button
                className="btn-ghost"
                style={{ fontSize: 12, fontWeight: 600, minWidth: 200, textAlign: 'center', padding: '6px 10px', textTransform: 'capitalize' }}
                onClick={() => { setRefDate(new Date()); setSelectedDay(new Date()) }}
              >
                {tituloNav}
              </button>
              <button className="btn-ghost" style={{ padding: '6px 8px' }} onClick={navProximo}>
                <ChevronRight size={16} />
              </button>
            </div>

            {/* Views */}
            <div style={{ display: 'flex', gap: 2, background: 'var(--bg-card)', border: '0.5px solid var(--borda-suave)', borderRadius: 6, padding: 2 }}>
              {[
                { key: 'dia',       icon: <CalendarDays size={13} />, label: 'Dia' },
                { key: 'semana',    icon: <LayoutGrid size={13} />,   label: 'Semana' },
                { key: 'mes',       icon: <LayoutGrid size={13} />,   label: 'Mês' },
                { key: 'confirmar', icon: <List size={13} />,         label: 'Confirmar Agendamento' },
                { key: 'lista',     icon: <List size={13} />,         label: 'Lista de Espera' },
              ].map(v => (
                <button
                  key={v.key}
                  onClick={() => setView(v.key as ViewMode)}
                  className={view === v.key ? 'btn-primary' : 'btn-ghost'}
                  style={{ padding: '5px 10px', fontSize: 12, display: 'flex', alignItems: 'center', gap: 4, borderRadius: 4, border: 'none' }}
                >
                  {v.icon} {v.label}
                </button>
              ))}
            </div>

            <button
              className="btn-ghost"
              style={{ padding: '6px 8px' }}
              onClick={() => { recarregarAgenda(); carregarDiasIndisponíveis().catch(() => {}) }}
              title="Atualizar"
            >
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            </button>

            <button
              className="btn-primary"
              style={{ display: 'flex', alignItems: 'center', gap: 6, opacity: buscandoSlot ? 0.7 : 1 }}
              disabled={buscandoSlot}
              onClick={abrirNovoProximoDisponivel}
            >
              {buscandoSlot
                ? <RefreshCw size={14} style={{ animation: 'spin 0.8s linear infinite' }} />
                : <Plus size={14} />
              }
              {buscandoSlot ? 'Buscando...' : 'Novo Agendamento'}
            </button>
          </div>
        </div>

        {/* Corpo principal */}
        <div className="page-body" style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column', paddingTop: 0 }}>
          <div className="card" style={{ flex: 1, display: 'flex', overflow: 'hidden', padding: 0 }}>

            {/* Conteúdo principal */}
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
              {view === 'dia'       && renderDia()}
              {view === 'semana'    && renderSemana()}
              {view === 'mes'       && renderMes()}
              {view === 'confirmar' && renderConfirmar()}
              {view === 'lista'     && renderLista()}
            </div>

            {/* Sidebar: mini calendário + legenda */}
            {renderSidebar()}
          </div>
        </div>
      </div>

      <AgendamentoModal
        open={modalOpen}
        onClose={() => { setModalOpen(false); setModoEncaixe(false) }}
        onSaved={aoSalvarAgendamento}
        agendamento={editAg}
        dataHoraInicio={slotInicio}
        profissionalPre={profissionais.find(p => p.id === profFiltro) ?? null}
        encaixeInicial={modoEncaixe}
        profissionaisIniciais={profissionais}
      />

      <NovoHorarioModal
        open={!!novoHorarioAg}
        agendamento={novoHorarioAg}
        onClose={() => setNovoHorarioAg(null)}
        onSaved={recarregarAgenda}
      />

      {bloqueioModalOpen && (
        <BloqueioAgendaModal
          onClose={() => setBloqueioModalOpen(false)}
          onChanged={() => { carregarDiasIndisponíveis().catch(() => {}) }}
          profissionais={profissionais}
          profissionalInicial={profFiltro}
          dataInicial={selectedDay}
        />
      )}

      <FichaPacienteModal
        open={buscaPacienteOpen}
        onClose={() => setBuscaPacienteOpen(false)}
        onAbrirAgendamento={abrirAgendamentoDaConsultaPaciente}
      />

      <PacienteCheckInFormModal
        open={modalPacienteOpen}
        paciente={pacienteDados}
        agendamento={agendamentoAtual}
        agendamentos={agendamentosAtuais}
        onClose={fecharModalPaciente}
        onSaved={() => { carregar(); carregarConfirmar() }}
        ocultarFinalizar={modalPacienteOcultarFinalizar}
      />

      <ConfirmarAtendidoModal
        agendamento={confirmarAtendidoAg}
        marcando={marcandoAtendido}
        onCancelar={() => { if (!marcandoAtendido) setConfirmarAtendidoAg(null) }}
        onConfirmar={confirmarMarcarAtendido}
      />
    </>
  )
}

function ConfirmarAtendidoModal({
  agendamento, marcando, onCancelar, onConfirmar,
}: {
  agendamento: AgendamentoListItem | null
  marcando: boolean
  onCancelar: () => void
  onConfirmar: () => void
}) {
  if (!agendamento) return null
  return (
    <div
      onClick={onCancelar}
      style={{
        position: 'fixed', inset: 0, zIndex: 1200,
        backgroundColor: 'rgba(0,0,0,0.6)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: 16,
      }}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{
          backgroundColor: 'var(--bg-card)', borderRadius: 12,
          width: '100%', maxWidth: 380,
          padding: '30px 26px 22px',
          boxShadow: '0 20px 60px rgba(0,0,0,0.4)',
          textAlign: 'center',
        }}
      >
        <div style={{
          width: 54, height: 54, borderRadius: '50%', margin: '0 auto 16px',
          background: 'var(--cor-primaria-light)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}>
          <CheckCircle2 size={26} style={{ color: 'var(--cor-primaria)' }} />
        </div>

        <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--texto-principal)', marginBottom: 8 }}>
          Marcar exame como atendido?
        </div>
        <div style={{ fontSize: 12.5, color: 'var(--texto-secundario)', lineHeight: 1.55, marginBottom: 24 }}>
          O exame de <strong style={{ color: 'var(--texto-principal)' }}>{agendamento.paciente_nome}</strong>
          {' '}será marcado como atendido. Essa ação não pode ser clicada por engano — confirme pra continuar.
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <button
            type="button"
            disabled={marcando}
            onClick={onConfirmar}
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
              padding: '10px 16px', borderRadius: 8,
              background: marcando ? '#15a073' : 'linear-gradient(135deg,#1D9E75,#15a073)',
              color: '#fff', border: 'none',
              fontSize: 13.5, fontWeight: 700, cursor: marcando ? 'not-allowed' : 'pointer',
              opacity: marcando ? 0.75 : 1,
              boxShadow: '0 2px 8px rgba(29,158,117,0.35)',
              letterSpacing: '0.02em',
              transition: 'opacity 0.15s',
            }}
            onMouseEnter={e => { if (!marcando) e.currentTarget.style.opacity = '0.88' }}
            onMouseLeave={e => { if (!marcando) e.currentTarget.style.opacity = '1' }}
          >
            <CheckCircle2 size={15} />
            {marcando ? 'Marcando...' : 'Sim, marcar atendido'}
          </button>
          <button
            type="button"
            disabled={marcando}
            onClick={onCancelar}
            style={{
              padding: '9px 16px', borderRadius: 8,
              background: 'none', border: '1px solid var(--borda-media)',
              color: 'var(--texto-secundario)',
              fontSize: 12.5, fontWeight: 600,
              cursor: marcando ? 'not-allowed' : 'pointer',
              opacity: marcando ? 0.6 : 1,
            }}
          >
            Não, cancelar
          </button>
        </div>
      </div>
    </div>
  )
}
