// NFR-MNT-001: a scenario's cases preserve component fixture isolation.
import { assertContractCase } from "../../../testkit/scenarios/contract-case.mjs";

type Hook = () => unknown | Promise<unknown>;
interface Fixtures { before: readonly Hook[]; after: readonly Hook[] }
type CaseArguments<T> = T extends readonly unknown[] ? [...T] : [T];

/** Runs one named UI contract with its bounded cleanup. */ export async function assertUICase(name: string, body: Hook, fixtures: Fixtures, timeout = 5_000): Promise<void> {
  await assertContractCase(name, { timeout }, async (context) => {
    for (const cleanup of fixtures.after) context.after(cleanup);
    for (const setup of fixtures.before) await setup();
    await body();
  });
}

/** Runs the supplied UI contracts in declaration order. */ export async function assertUICases<T>(
  rows: readonly T[], name: string, body: (...args: CaseArguments<T>) => unknown,
  fixtures: Fixtures, timeout = 5_000,
): Promise<void> {
  for (const [index, row] of rows.entries()) {

    const args = (Array.isArray(row) ? row : [row]) as CaseArguments<T>;
    await assertUICase(`${name} [row ${index + 1}: ${JSON.stringify(row)}]`, () => body(...args), fixtures, timeout);
  }
}
