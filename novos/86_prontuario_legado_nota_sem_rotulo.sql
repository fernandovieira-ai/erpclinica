-- =============================================================
-- 86_prontuario_legado_nota_sem_rotulo.sql
-- DOCTORS as vezes grava um campo de observacao sem rotulo (32 bytes em
-- branco), normalmente o ultimo campo da consulta - a extracao anterior
-- descartava esse conteudo silenciosamente. Ver skill
-- doctors-medicamentos-btrieve / padroes.md secao 64.
-- Rodar no database do cliente.
-- Pre-requisito: 85_prontuario_legado.sql ja aplicado.
-- =============================================================

SET client_encoding = 'LATIN1';

ALTER TABLE tab_prontuario_legado ADD COLUMN IF NOT EXISTS nota_sem_rotulo TEXT;
COMMENT ON COLUMN tab_prontuario_legado.nota_sem_rotulo IS 'Campo de observacao sem rotulo na tela do DOCTORS (texto livre, geralmente o ultimo campo preenchido da consulta)';
