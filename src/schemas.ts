// Input contracts. Everything that crosses the API boundary is parsed here;
// nothing downstream sees unvalidated data. Amounts are integer cents.

import { z } from "zod";

const cents = z.number().int().refine(Number.isSafeInteger, "must be a safe integer (cents)");
const positiveCents = cents.refine((n) => n > 0, "must be greater than zero");
const nonNegativeCents = cents.refine((n) => n >= 0, "must not be negative");

export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, "not a real calendar date");

export const GST_TREATMENTS = ["taxable", "gst_free", "export", "input_taxed", "out_of_scope"] as const;
export type GstTreatment = (typeof GST_TREATMENTS)[number];

/**
 * `meal_entertainment` is food and drink provided as entertainment (the 50/50 split method can apply to it);
 * `entertainment` is other entertainment, such as recreation, tickets or holidays.
 */
export const CATEGORIES = ["general", "capital", "entertainment", "meal_entertainment", "motor_vehicle"] as const;
export type Category = (typeof CATEGORIES)[number];

export const lineSchema = z
  .object({
    description: z.string().trim().min(1).max(500),
    quantity: z.number().positive().max(1e9).optional(),
    /** Line total in cents, positive. Credit/adjustment notes set `adjustment` on the transaction instead. */
    amountCents: positiveCents,
    /** Omit when unknown: the auditor classifies it (rules first, AI only if rules cannot). */
    gstTreatment: z.enum(GST_TREATMENTS).optional(),
    category: z.enum(CATEGORIES).default("general"),
    /** Business-use share of the line, 0–100. Credits and deductions are limited to it. */
    businessUsePercent: z.number().int().min(0).max(100).default(100),
    /** The tax code printed beside the line on the document, as printed (e.g. "*", "#", "GST", "FRE"). Kept for the audit trail. */
    printedTaxCode: z.string().trim().min(1).max(16).optional(),
    /**
     * What the printed code means, read from the document's own legend: true when the line is marked as
     * including GST, false when the document marks GST lines and this one is not marked. Omit when the
     * document has no per-line marking.
     */
    printedTaxable: z.boolean().optional(),
  })
  .strict();

export const taxInvoiceSchema = z
  .object({
    /** The document says it is intended to be a tax invoice. */
    labelledTaxInvoice: z.boolean(),
    sellerName: z.string().trim().max(200).optional(),
    sellerAbn: z.string().trim().max(20).optional(),
    issueDate: isoDate.optional(),
    /** Brief description, quantity and price of what was sold. */
    itemsDescribed: z.boolean(),
    /** GST amount shown on the invoice, if any. */
    gstShownCents: nonNegativeCents.optional(),
    /** The invoice shows how far each sale is taxable (or says the total includes GST when all of it is). */
    taxableExtentShown: z.boolean(),
    buyerName: z.string().trim().max(200).optional(),
    buyerAbn: z.string().trim().max(20).optional(),
  })
  .strict();

export const payrollSchema = z
  .object({
    employeeId: z.string().trim().min(1).max(64),
    payday: isoDate,
    grossCents: nonNegativeCents,
    /** PAYG withheld from this pay (W2). */
    withheldCents: nonNegativeCents,
    /** Ordinary time earnings in this pay (the super guarantee base). */
    oteCents: nonNegativeCents,
    /** OTE already paid to this employee earlier in the same financial year (or quarter before Payday Super). */
    priorOteInPeriodCents: nonNegativeCents.default(0),
  })
  .strict()
  .refine((p) => p.withheldCents <= p.grossCents, { path: ["withheldCents"], message: "PAYG withheld cannot exceed gross pay" });

export const transactionSchema = z
  .object({
    idempotencyKey: z.string().min(8).max(128).regex(/^[A-Za-z0-9_.:-]+$/, "letters, digits and _ . : - only"),
    kind: z.enum(["sale", "purchase", "payroll"]),
    /** Invoice/issue date: attribution date on an accruals basis. */
    date: isoDate,
    /** Date fully paid: attribution date on a cash basis. Omit while unpaid. */
    paidDate: isoDate.optional(),
    description: z.string().trim().max(1000).default(""),
    currency: z.literal("AUD"),
    /** Whether line amounts already include GST. */
    amountsIncludeGst: z.boolean().default(true),
    /** Credit or adjustment note: reverses the GST effect of the lines. */
    adjustment: z.boolean().default(false),
    counterparty: z
      .object({
        name: z.string().trim().min(1).max(200),
        abn: z.string().trim().max(20).optional(),
        invoiceNumber: z.string().trim().max(64).optional(),
        /** Supplier gave a "Statement by a supplier" (hobby, private, etc.): no withholding. */
        statementBySupplier: z.boolean().default(false),
      })
      .strict(),
    lines: z.array(lineSchema).max(500).default([]),
    /** GST the document says is payable; checked against the engine's figure. */
    statedGstCents: nonNegativeCents.optional(),
    /** The document's printed subtotal, excluding GST. Checked against the GST and the total. */
    statedSubtotalCents: nonNegativeCents.optional(),
    /** The document's printed total, including GST. Checked against the lines and the subtotal plus GST. */
    statedTotalCents: nonNegativeCents.optional(),
    taxInvoice: taxInvoiceSchema.optional(),
    /** For entertainment: the benefit is subject to FBT (which makes it deductible and its GST creditable). */
    fbtApplies: z.boolean().default(false),
    payroll: payrollSchema.optional(),
  })
  .strict()
  .superRefine((t, ctx) => {
    if (t.kind === "payroll" && !t.payroll) ctx.addIssue({ code: "custom", path: ["payroll"], message: "required when kind is payroll" });
    if (t.kind !== "payroll" && t.payroll) ctx.addIssue({ code: "custom", path: ["payroll"], message: "only allowed when kind is payroll" });
    if (t.kind !== "payroll" && t.lines.length === 0) ctx.addIssue({ code: "custom", path: ["lines"], message: "at least one line is required" });
    if (t.kind === "payroll" && t.lines.length > 0) ctx.addIssue({ code: "custom", path: ["lines"], message: "payroll carries its amounts in payroll, not lines" });
  });

export type TransactionInput = z.infer<typeof transactionSchema>;
export type LineInput = z.infer<typeof lineSchema>;
export type TaxInvoiceInput = z.infer<typeof taxInvoiceSchema>;
export type PayrollInput = z.infer<typeof payrollSchema>;

export const batchSchema = z.object({ transactions: z.array(z.unknown()).min(1).max(100) }).strict();

export const basQuerySchema = z
  .object({
    from: isoDate,
    to: isoDate,
    basis: z.enum(["cash", "accruals"]).optional(),
    simpler: z.enum(["true", "false"]).optional(),
  })
  .refine((q) => q.from <= q.to, "from must not be after to");

/** What the AI tier may return. Anything else is rejected and the request escalates. */
export const aiClassificationSchema = z
  .object({
    lines: z
      .array(
        z.object({
          index: z.number().int().min(0),
          gstTreatment: z.enum(GST_TREATMENTS),
          category: z.enum(CATEGORIES),
          confidence: z.number().min(0).max(1),
          reason: z.string().max(300),
        }),
      )
      .min(1),
    anomalies: z.array(z.string().max(300)).max(10).default([]),
  })
  .strict();

export type AiClassification = z.infer<typeof aiClassificationSchema>;

export function formatZodError(err: z.ZodError): Array<{ path: string; message: string }> {
  return err.issues.map((i) => ({ path: i.path.join(".") || "(root)", message: i.message }));
}
