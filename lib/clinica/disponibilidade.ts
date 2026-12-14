// Regra de disponibilidade do profissional: exceção de dia todo (nao_atende=true) bloqueia o dia
// inteiro; os demais casos (exceção com horário, grade semanal, pausas, bloqueios pontuais) se
// somam — cada um recusa só o próprio intervalo, sem se sobrepor aos outros (padroes.md §35).
// Compartilhada entre GET /profissionais/[id]/disponibilidade e POST /agendamentos,
// pra que a validação do lançamento rode no servidor em 1 ida ao banco (sem chamada extra do front).

export interface DadosDisponibilidade {
  dia_semana: number // 0=domingo ... 6=sábado
  excecao: { nao_atende: boolean; hora_inicio: string | null; hora_fim: string | null; descricao: string | null } | null
  agenda:  { ativo: boolean; hora_inicio: string; hora_fim: string } | null
  pausas:  { hora_inicio: string; hora_fim: string }[]
  // Faixas bloqueadas só nesta data (tab_agenda_profissional_bloqueio) — valem por cima de tudo
  bloqueios?: { hora_inicio: string; hora_fim: string; motivo: string | null }[]
}

export type ResultadoDisponibilidade = { disponivel: true } | { disponivel: false; razao: string }

const NOMES_DIA = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado']

// Colunas prontas pra um SELECT. Parâmetros fixos: $1 = profissional_id, $2 = empresa_id.
// `dataExpr` é uma expressão SQL que resulta em DATE (ex.: `$3::date`).
// ATENÇÃO: `dataExpr` é concatenada no SQL — passe SOMENTE literais/expressões escritas no código
// (sempre com placeholders $N), NUNCA texto vindo de requisição, senão vira SQL injection.
export function sqlDadosDisponibilidade(dataExpr: string): string {
  const hhmm = (c: string) => `SUBSTRING(${c}::text, 1, 5)`
  return `
    EXTRACT(DOW FROM ${dataExpr})::int AS dia_semana,
    (SELECT row_to_json(x) FROM (
       SELECT nao_atende, ${hhmm('hora_inicio')} AS hora_inicio, ${hhmm('hora_fim')} AS hora_fim, descricao
       FROM tab_agenda_profissional_excecao
       WHERE profissional_id = $1 AND empresa_id = $2 AND data = ${dataExpr} LIMIT 1) x) AS excecao,
    (SELECT row_to_json(x) FROM (
       SELECT ativo, ${hhmm('hora_inicio')} AS hora_inicio, ${hhmm('hora_fim')} AS hora_fim
       FROM tab_agenda_profissional
       WHERE profissional_id = $1 AND empresa_id = $2 AND dia_semana = EXTRACT(DOW FROM ${dataExpr})::int LIMIT 1) x) AS agenda,
    (SELECT COALESCE(json_agg(json_build_object('hora_inicio', ${hhmm('hora_inicio')}, 'hora_fim', ${hhmm('hora_fim')})), '[]'::json)
       FROM tab_agenda_profissional_pausa
       WHERE profissional_id = $1 AND empresa_id = $2 AND dia_semana = EXTRACT(DOW FROM ${dataExpr})::int) AS pausas,
    (SELECT COALESCE(json_agg(json_build_object('hora_inicio', ${hhmm('hora_inicio')}, 'hora_fim', ${hhmm('hora_fim')}, 'motivo', motivo)), '[]'::json)
       FROM tab_agenda_profissional_bloqueio
       WHERE profissional_id = $1 AND empresa_id = $2 AND data = ${dataExpr}) AS bloqueios`
}

// horaInicio/horaFim no formato HH:MM (horário local da clínica)
export function avaliarDisponibilidade(
  dados: DadosDisponibilidade,
  horaInicio: string,
  horaFim: string,
): ResultadoDisponibilidade {
  const { excecao, agenda, pausas, bloqueios } = dados

  if (excecao?.nao_atende) {
    return { disponivel: false, razao: 'Profissional não atende nesta data (exceção)' }
  }

  // Exceção com horário (nao_atende=false + hora_inicio/hora_fim): data específica em que o
  // profissional NÃO atende só naquele intervalo (ex.: reunião) — fora dele vale a grade semanal
  // normal do dia, igual um bloqueio pontual. NÃO substitui o expediente do dia (padroes.md §35).
  if (excecao && excecao.hora_inicio && excecao.hora_fim) {
    if (horaInicio < excecao.hora_fim && horaFim > excecao.hora_inicio) {
      return {
        disponivel: false,
        razao: `Profissional não atende de ${excecao.hora_inicio} a ${excecao.hora_fim} nesta data${excecao.descricao ? `: ${excecao.descricao}` : ''}`,
      }
    }
  }

  if (!agenda || !agenda.ativo) {
    return { disponivel: false, razao: `Profissional não atende ${NOMES_DIA[dados.dia_semana]}` }
  }
  if (horaInicio < agenda.hora_inicio || horaFim > agenda.hora_fim) {
    return {
      disponivel: false,
      razao: `Profissional atende apenas de ${agenda.hora_inicio} a ${agenda.hora_fim} neste dia`,
    }
  }
  for (const pausa of pausas ?? []) {
    // Fim da pausa é inclusivo: um agendamento que começa exatamente no minuto de fim ainda
    // conflita — só o slot seguinte fica livre (mesma regra do front em pausaDoSlot()).
    if (horaInicio <= pausa.hora_fim && horaFim > pausa.hora_inicio) {
      return { disponivel: false, razao: `Conflito com período de pausa (${pausa.hora_inicio} - ${pausa.hora_fim})` }
    }
  }

  for (const b of bloqueios ?? []) {
    if (horaInicio < b.hora_fim && horaFim > b.hora_inicio) {
      return {
        disponivel: false,
        razao: `Horário bloqueado (${b.hora_inicio} - ${b.hora_fim})${b.motivo ? `: ${b.motivo}` : ''}`,
      }
    }
  }
  return { disponivel: true }
}
