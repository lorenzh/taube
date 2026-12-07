let loaded: Promise<typeof import("node:sqlite")> | undefined;
export function sqliteDatabase() {
  loaded ??= loadSqlite();
  return loaded;
}

async function loadSqlite() {
  // Node 22 emits this warning synchronously on the first load of node:sqlite.
  const emitWarning = process.emitWarning;
  process.emitWarning = (...args) => {
    if (
      args[0] ===
        "SQLite is an experimental feature and might change at any time" &&
      args[1] === "ExperimentalWarning"
    )
      return;
    Reflect.apply(emitWarning, process, args);
  };
  try {
    return await import("node:sqlite");
  } finally {
    process.emitWarning = emitWarning;
  }
}
