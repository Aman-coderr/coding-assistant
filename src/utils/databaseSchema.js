export function generateCreateTableSQL(dbSchema) {
  if (!dbSchema?.tables?.length) return null;

  const statements = [];

  for (const table of dbSchema.tables) {
    const fields = (table.fields || []).map(f => {
      const constraints = (f.constraints || []).join(" ");
      return `  ${f.name} ${f.type || "TEXT"} ${constraints}`.trimEnd();
    });

    let sql = `CREATE TABLE IF NOT EXISTS ${table.name} (\n${fields.join(",\n")}\n)`;
    statements.push(sql + ";");
  }

  // Add foreign keys as ALTER TABLE (safer — handles table creation order)
  for (const table of dbSchema.tables) {
    if (table.foreignKeys) {
      for (const fk of table.foreignKeys) {
        statements.push(
          `ALTER TABLE ${table.name} ADD CONSTRAINT fk_${table.name}_${fk.field} ` +
          `FOREIGN KEY (${fk.field}) REFERENCES ${fk.references} ON DELETE ${fk.onDelete || "CASCADE"};`
        );
      }
    }
  }

  // Add indexes
  for (const table of dbSchema.tables) {
    if (table.indexes) {
      for (const idx of table.indexes) {
        const idxName = `idx_${table.name}_${idx.replace(/,/g, "_")}`;
        statements.push(
          `CREATE INDEX IF NOT EXISTS ${idxName} ON ${table.name} (${idx});`
        );
      }
    }
  }

  return statements.join("\n");
}
