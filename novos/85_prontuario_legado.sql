-- =============================================================
-- 85_prontuario_legado.sql
-- Historico clinico importado de sistema legado (ex.: DOCTORS/hiiltcor) -
-- NAO exige agendamento (dado de confianca menor: sem hora exata, medico
-- nem sempre identificavel). Ver padroes.md para contexto completo.
-- Rodar no database do cliente.
-- =============================================================

SET client_encoding = 'LATIN1';

CREATE TABLE IF NOT EXISTS tab_prontuario_legado (
  id                       SERIAL        PRIMARY KEY,
  empresa_id               INT           NOT NULL REFERENCES tab_empresa(id),
  paciente_id              INT           NOT NULL REFERENCES tab_pessoa(id),
  profissional_id          INT           NULL     REFERENCES tab_pessoa(id),
  profissional_nome_origem VARCHAR(100),
  data_consulta            DATE          NOT NULL,
  tipo_consulta            VARCHAR(30),
  queixas                  TEXT,
  hda                      TEXT,
  antecedentes_familiares  TEXT,
  antecedentes_pessoais    TEXT,
  habitos                  TEXT,
  alergias                 TEXT,
  exame_fisico             TEXT,
  altura                   TEXT,
  peso                     TEXT,
  pressao                  TEXT,
  fc                       TEXT,
  exames                   TEXT,
  ecg                      TEXT,
  rx                       TEXT,
  teste_esforco            TEXT,
  diagnostico              TEXT,
  medicacao                TEXT,
  outras_condutas          TEXT,
  resumo_historia_anterior TEXT,
  resumo_hda               TEXT,
  habitos_alimentares      TEXT,
  fatos_importantes        TEXT,
  medicacoes_em_uso        TEXT,
  hdx_diagnostica          TEXT,
  exames_solicitados       TEXT,
  assinatura               TEXT,
  procedimento_cirurgico   TEXT,
  pa                       TEXT,
  imc                      TEXT,
  laboratorio              TEXT,
  outros                   TEXT,
  observacoes              TEXT,
  risco                    TEXT,
  origem_sistema           VARCHAR(20)   NOT NULL DEFAULT 'DOCTORS',
  origem_codigo_paciente   INT,
  created_at               TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_prontuario_legado_paciente ON tab_prontuario_legado(paciente_id);
CREATE INDEX IF NOT EXISTS idx_prontuario_legado_empresa  ON tab_prontuario_legado(empresa_id);
-- consulta de rollback: achar tudo que veio de um import especifico por codigo de origem
CREATE INDEX IF NOT EXISTS idx_prontuario_legado_origem   ON tab_prontuario_legado(origem_sistema, origem_codigo_paciente);

COMMENT ON TABLE tab_prontuario_legado IS 'Historico clinico importado de sistema legado (sem agendamento, sem garantia de profissional identificado) - timeline mostra como card somente-leitura';
COMMENT ON COLUMN tab_prontuario_legado.profissional_id IS 'NULL quando o nome do medico na origem nao resolveu com confianca pra um profissional cadastrado';
COMMENT ON COLUMN tab_prontuario_legado.profissional_nome_origem IS 'Texto cru do campo medico na origem, sempre preenchido mesmo quando profissional_id resolveu';
COMMENT ON COLUMN tab_prontuario_legado.origem_codigo_paciente IS 'Codigo do paciente no sistema de origem (ex.: CodPaciente do DOCTORS) - usado para rastrear/reverter um import especifico';

-- GRANT obrigatorio em tabela nova (ver padroes.md secao 8 - role de app != owner da migration)
DO $$
DECLARE
  app_role text := current_database();
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON tab_prontuario_legado TO %I', app_role);
  EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE tab_prontuario_legado_id_seq TO %I', app_role);
END $$;
