import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Same pattern as scan_migrations in deploy/contabo/deploy-app: the Contabo gate
// refuses any new migration line that drops, truncates, deletes, retypes or renames.
const GATE = /DROP\s+(TABLE|COLUMN|SCHEMA|DATABASE|CONSTRAINT|INDEX|TYPE)|TRUNCATE|DELETE\s+FROM|ALTER\s+COLUMN.*TYPE|RENAME/i;

describe("NFCore Bloco Comercial 1 migrations pass the Contabo deploy gate", () => {
  it.each(["0031_nfcore_command_commerce.sql", "0032_nfcore_command_commerce_ordering.sql"])(
    "%s has no line the gate refuses",
    (file) => {
      const lines = readFileSync(resolve("drizzle", file), "utf8").split("\n");
      expect(lines.filter((line) => GATE.test(line))).toEqual([]);
    },
  );

  it("the gate script still uses the pattern mirrored here", () => {
    const gate = readFileSync(resolve("deploy/contabo/deploy-app"), "utf8");
    expect(gate).toContain(
      "DROP[[:space:]]+(TABLE|COLUMN|SCHEMA|DATABASE|CONSTRAINT|INDEX|TYPE)|TRUNCATE|DELETE[[:space:]]+FROM|ALTER[[:space:]]+COLUMN.*TYPE|RENAME",
    );
  });
});
