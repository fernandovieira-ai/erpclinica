import { z } from 'zod'

export const dreAgrupamentoSchema = z.object({
  tipo_id: z.number().int().positive(),
  itens: z.array(z.object({
    categoria_id:    z.number().int().positive(),
    grupo_descricao: z.string().trim().max(80).optional().nullable(),
  })),
})

export type DreAgrupamentoInput = z.infer<typeof dreAgrupamentoSchema>
