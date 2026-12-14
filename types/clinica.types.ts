export interface Especialidade {
  id:         number
  empresa_id: number
  descricao:  string
  cor:        string
  ativo:      boolean
  created_at: string
}

export interface AgendamentoTipo {
  id:          number
  empresa_id:  number
  descricao:   string
  duracao_min: number
  cor:         string
  valor:       number | null
  ativo:       boolean
  created_at:  string
}

export interface AgendaProfissional {
  id:              number
  empresa_id:      number
  profissional_id: number
  dia_semana:      number   // 0=Dom ... 6=Sáb
  hora_inicio:     string   // "HH:MM"
  hora_fim:        string
  intervalo_min:   number
  ativo:           boolean
}

export type StatusAgendamento =
  | 'AGENDADO'
  | 'CONFIRMADO'
  | 'AGUARDANDO'
  | 'ATENDIDO'
  | 'FALTOU'
  | 'CANCELADO'

export interface Agendamento {
  id:                    number
  empresa_id:            number
  paciente_id:           number
  paciente_nome:         string
  paciente_celular:      string | null
  paciente_cpf:          string | null
  profissional_id:       number
  profissional_nome:     string
  profissional_eh_clinica: boolean
  medico_solicitante_id:   number | null
  medico_solicitante_nome: string | null
  tipo_id:               number | null
  tipo_descricao:        string | null
  tipo_cor:              string | null
  tipo_duracao_min:      number | null
  tipo_voa_clinical_type: string | null
  tipo_eh_exame:         boolean | null
  especialidade_id:      number | null
  especialidade_descricao: string | null
  especialidade_cor:     string | null
  data_hora_inicio:      string   // ISO string
  data_hora_fim:         string
  status:                       StatusAgendamento
  motivo:                       string | null
  observacao:                   string | null
  categoria_id:                 number | null
  categoria_descricao:          string | null
  horario_chegada:              string | null
  horario_inicio_atendimento:   string | null
  eh_encaixe:                   boolean
  encaixe_motivo:               string | null
  periodo:                      'MANHA' | 'TARDE' | null
  avulso:                       boolean
  created_by:                   string | null
  created_at:                   string
  updated_at:                   string
}

export type AgendamentoListItem = Pick<
  Agendamento,
  | 'id' | 'paciente_id' | 'paciente_nome' | 'paciente_celular'
  | 'profissional_id' | 'profissional_nome' | 'profissional_eh_clinica'
  | 'medico_solicitante_id' | 'medico_solicitante_nome'
  | 'tipo_id' | 'tipo_descricao' | 'tipo_cor' | 'tipo_voa_clinical_type' | 'tipo_eh_exame'
  | 'especialidade_id' | 'especialidade_descricao'
  | 'data_hora_inicio' | 'data_hora_fim' | 'status' | 'motivo' | 'observacao'
  | 'categoria_id' | 'categoria_descricao'
  | 'horario_chegada' | 'horario_inicio_atendimento'
  | 'eh_encaixe' | 'encaixe_motivo' | 'periodo' | 'avulso'
  | 'created_by' | 'created_at'
> & {
  tipo_valor?: number | null
  tipo_valor_prazo?: number | null
  recebimento_id?: number | null
  status_recebimento?: string | null
  total_recebimento?: number | null
  movimento_caixa_id?: number | null
  movimento_banco_id?: number | null
  batch_agendamento_id?: number | null
  forma_pagamento?: string | null
  forma_pagamento_tipo?: string | null
}

export interface AgendamentoListResponse {
  dados: AgendamentoListItem[]
  total: number
}

export interface CategoriaListItem {
  id:        number
  descricao: string
  ativo:     boolean
}

export interface CategoriaListResponse {
  dados:  CategoriaListItem[]
  total:  number
  pages:  number
}

export interface TipoAtendimentoListItem {
  id:                number
  descricao:         string
  duracao_min:       number
  cor:               string
  valor:             number | null
  ativo:             boolean
  voa_clinical_type: string | null
  eh_exame:          boolean
}

export interface ProfissionalTipoPercentualItem {
  tipo_id:                  number
  descricao:                string
  ativo:                    boolean
  percentual_profissional:  number | null
  valor_fixo:               number | null
}

export interface TipoAtendimentoListResponse {
  dados:  TipoAtendimentoListItem[]
  total:  number
  pages:  number
}

export interface TipoCategoriaValorItem {
  categoria_id: number
  descricao:    string
  valor:        number | null
  valor_prazo:  number | null
}

export interface Prontuario {
  id:                      number
  empresa_id:              number
  agendamento_id:          number
  paciente_id:             number
  profissional_id:         number
  queixas:                 string | null
  hda:                     string | null
  antecedentes_familiares: string | null
  antecedentes_pessoais:   string | null
  habitos:                 string | null
  alergias:                string | null
  exame_fisico:            string | null
  peso:                    number | null
  imc:                     number | null
  pressao:                 string | null
  exames:                  string | null
  diagnostico:             string | null
  medicacao:               string | null
  outras_condutas:         string | null
  created_by:              string | null
  created_at:              string
  updated_at:              string
}

export interface ProntuarioAnexo {
  id:             number
  agendamento_id: number
  nome_arquivo:   string
  tipo_mime:      string | null
  tamanho_bytes:  number | null
  created_by:     string | null
  created_at:     string
}

export interface ReceitaMedica {
  id:                   number
  empresa_id:           number
  agendamento_id:       number
  paciente_id:          number
  profissional_id:      number
  memed_prescricao_id:  string | null
  url_receita:          string | null
  medicamentos:         string | null
  created_by:           string | null
  created_at:           string
}

export interface ReceitaSistemaItem {
  id:                 number
  receita_id:         number
  medicamento_nome:   string
  codigo_produto:     string | null
  apresentacao:       string | null
  forma_farmaceutica: string | null
  via_administracao:  string | null
  posologia:          string
  duracao:            string | null
  quantidade:         string | null
  ordem:              number
}

export interface ReceitaSistemaRegistro {
  id:             number
  agendamento_id: number
  paciente_id:    number
  observacoes:    string | null
  created_by:     string | null
  created_at:     string
  itens:          ReceitaSistemaItem[]
}

export interface AtestadoMedicoRegistro {
  id:               number
  agendamento_id:   number
  paciente_id:      number
  tipo:             'AFASTAMENTO' | 'COMPARECIMENTO' | 'PERSONALIZADO'
  dias_afastamento: number | null
  data_inicio:      string
  cid:              string | null
  texto:            string
  created_by:       string | null
  created_at:       string
}

export interface ReceituarioEspecialRegistro {
  id:                number
  agendamento_id:    number
  paciente_id:       number
  prescricao:        string
  paciente_endereco: string | null
  created_by:        string | null
  created_at:        string
}

export interface ExamePadrao {
  id:         number
  nome:       string
  created_at: string
}

export interface SolicitacaoExameRegistro {
  id:                number
  agendamento_id:    number
  paciente_id:       number
  caracter:          'ROTINA' | 'URGENCIA'
  indicacao_clinica: string | null
  exames:            string
  created_by:        string | null
  created_at:        string
}

// Historico clinico importado de sistema legado (ex.: DOCTORS) - sem agendamento,
// mostrado como card somente-leitura na mesma timeline das consultas.
export interface ProntuarioLegadoRegistro {
  id:                       number
  paciente_id:              number
  profissional_id:          number | null
  profissional_nome_origem: string | null
  profissional_nome:        string | null
  data_consulta:            string
  tipo_consulta:            string | null
  queixas:                  string | null
  hda:                      string | null
  antecedentes_familiares:  string | null
  antecedentes_pessoais:    string | null
  habitos:                  string | null
  alergias:                 string | null
  exame_fisico:             string | null
  altura:                   string | null
  peso:                     string | null
  pressao:                  string | null
  fc:                       string | null
  exames:                   string | null
  ecg:                      string | null
  rx:                       string | null
  teste_esforco:            string | null
  diagnostico:              string | null
  medicacao:                string | null
  outras_condutas:          string | null
  resumo_historia_anterior: string | null
  resumo_hda:               string | null
  habitos_alimentares:      string | null
  fatos_importantes:        string | null
  medicacoes_em_uso:        string | null
  hdx_diagnostica:          string | null
  exames_solicitados:       string | null
  assinatura:               string | null
  procedimento_cirurgico:   string | null
  pa:                       string | null
  imc:                      string | null
  laboratorio:              string | null
  outros:                   string | null
  observacoes:              string | null
  risco:                    string | null
  nota_sem_rotulo:          string | null
  origem_sistema:           string
  convenio_origem:          string | null
  valor_origem:             string | null
  hora_origem:              string | null
  origem_tipo_registro:     string
}

export interface ProfissionalListItem {
  id:              number
  nome:            string
  eh_clinica?:     boolean
  especialidades:  { id: number; descricao: string; cor: string }[]
  agenda:          AgendaProfissional[]
  tipo_ids?:       number[]
}
