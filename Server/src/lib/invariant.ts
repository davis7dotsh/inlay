// The one invariant() helper of the port (plan question Q3, decided
// 2026-12-01), copied from the stack-port invariant package as the port brief says.
// It is the only module where the gate rule effect-untyped-throw allows a throw.
import { Data } from "effect";

/** A state the code makes impossible was reached: a programmer error, never a user error. */
export class InvariantViolation extends Data.Error<{ readonly message: string }> {}

/**
 * Asserts a state the code makes impossible. When the condition is false it
 * throws an InvariantViolation. Inside an Effect (Effect.gen, Effect.fn,
 * Effect.sync) the throw becomes a defect, the same as Effect.die. Never use
 * it for anything a user, an input, the network or a file can cause.
 */
export function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) throw new InvariantViolation({ message });
}
