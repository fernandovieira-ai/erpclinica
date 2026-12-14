SET client_encoding = 'LATIN1';

-- =============================================================
-- 88_excecao_horario_comentario.sql
-- So atualiza o COMMENT ON COLUMN de tab_agenda_profissional_excecao.
-- Nao mexe em dado nem em estrutura - migration 11 tinha comentado essas
-- colunas com o significado ANTIGO de hora_inicio/hora_fim ("atende com
-- horario especial", substituindo o expediente do dia todo). A regra foi
-- invertida (padroes.md Sec. 35): com nao_atende=false, hora_inicio/hora_fim
-- agora significam "NAO atende so nesse intervalo da data" (igual um
-- bloqueio pontual), e o resto do expediente normal do dia continua valendo.
-- Corrige so a documentacao do schema pra nao confundir quem olhar o
-- \d+ /information_schema depois.
-- =============================================================

COMMENT ON COLUMN tab_agenda_profissional_excecao.nao_atende IS
  'true = nao atende o dia todo nesta data; false = nao atende so no intervalo hora_inicio/hora_fim (resto do expediente normal do dia continua valendo)';

COMMENT ON COLUMN tab_agenda_profissional_excecao.hora_inicio IS
  'NULL se nao_atende=true (dia todo); senao, inicio do intervalo em que o profissional NAO atende nesta data (bloqueio pontual, nao substitui o expediente)';

COMMENT ON COLUMN tab_agenda_profissional_excecao.hora_fim IS
  'NULL se nao_atende=true (dia todo); senao, fim do intervalo em que o profissional NAO atende nesta data (bloqueio pontual, nao substitui o expediente)';

COMMENT ON COLUMN tab_agenda_profissional_excecao.intervalo_min IS
  'Historico/nao usado pela regra atual de disponibilidade (ver lib/clinica/disponibilidade.ts) - mantido so por compatibilidade de schema';
