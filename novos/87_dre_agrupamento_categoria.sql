-- =============================================================
-- 87_dre_agrupamento_categoria.sql
-- Agrupamento de categorias (convênio) por tipo de atendimento,
-- só pra exibição na Receita Bruta do DRE Gerencial.
-- Rodar no database do cliente: fin_{slug}
--
-- Regra do cliente (clínica): o agrupamento é por TIPO DE ATENDIMENTO,
-- não geral por convênio - ex.: no TCP, "UNIMED RIO VERDE" e
-- "UNIMED EXTERNO" podem entrar juntas como "UNIMED", enquanto em outro
-- tipo de atendimento essas mesmas categorias continuam separadas.
-- Sem linha cadastrada pra uma categoria naquele tipo = aparece normal
-- (pelo nome da própria categoria).
-- =============================================================

SET client_encoding = 'LATIN1';

CREATE TABLE IF NOT EXISTS tab_dre_agrupamento_categoria (
  id              SERIAL        PRIMARY KEY,
  empresa_id      INT           NOT NULL REFERENCES tab_empresa(id),
  tipo_id         INT           NOT NULL REFERENCES tab_agendamento_tipo(id) ON DELETE CASCADE,
  categoria_id    INT           NOT NULL REFERENCES tab_categoria(id) ON DELETE CASCADE,
  grupo_descricao VARCHAR(80)   NOT NULL,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ,
  UNIQUE (empresa_id, tipo_id, categoria_id)
);

CREATE INDEX IF NOT EXISTS idx_dre_agrup_tipo ON tab_dre_agrupamento_categoria(empresa_id, tipo_id);

COMMENT ON TABLE tab_dre_agrupamento_categoria IS
  'Agrupamento opcional de categorias/convênio por tipo de atendimento, usado só pra exibição da Receita Bruta no DRE Gerencial (não afeta repasse nem nenhum outro cálculo)';
COMMENT ON COLUMN tab_dre_agrupamento_categoria.grupo_descricao IS
  'Nome do grupo exibido no DRE (ex.: UNIMED) - varias categorias do mesmo tipo podem compartilhar o mesmo grupo_descricao';

-- GRANT obrigatorio em tabela nova (ver padroes.md secao 8 - role de app != owner da migration)
DO $$
DECLARE
  app_role text := current_database();
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON tab_dre_agrupamento_categoria TO %I', app_role);
  EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE tab_dre_agrupamento_categoria_id_seq TO %I', app_role);
END $$;
