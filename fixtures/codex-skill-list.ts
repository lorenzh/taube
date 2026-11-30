import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

// Keep stdin open until Codex responds. Closing it early stops the app server.
const server = spawn("codex", ["app-server"], {
  stdio: ["pipe", "pipe", "inherit"],
});
const timeout = setTimeout(() => server.kill("SIGKILL"), 8_000);
const lines = createInterface({ input: server.stdout });
const requests = [
  {
    id: 1,
    method: "initialize",
    params: {
      clientInfo: { name: "taube-plugin-test", version: "0.1.0" },
      capabilities: null,
    },
  },
  { method: "initialized" },
  { id: 2, method: "skills/list", params: { forceReload: true } },
];

async function listSkills() {
  try {
    server.stdin.write(
      `${requests.map((request) => JSON.stringify(request)).join("\n")}\n`,
    );
    for await (const line of lines) {
      const response = JSON.parse(line);
      if (response.id === 2) {
        if (response.error) {
          throw new Error(response.error.message);
        }
        return response.result.data[0].skills;
      }
    }
    throw new Error("Codex app-server exited without returning skills/list");
  } finally {
    clearTimeout(timeout);
    server.stdin.end();
    server.kill("SIGKILL");
  }
}

console.log(JSON.stringify(await listSkills()));
