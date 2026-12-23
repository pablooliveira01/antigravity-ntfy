import test from "node:test";
import assert from "node:assert/strict";
import {
  PROFILES,
  ERROR_REASONS,
  parseEnvContent,
  stripMarkdown,
  pickCleanLine,
  cleanFallbackFromPrompt,
  extractTextFromRecord,
  formatTargetPath,
  formatFirstCommandLine,
  buildToolDecision,
  parseConfirmLogLine,
  buildConfirmMessage,
  buildNtfyPayload,
  isGlogLineRecent
} from "../notify-agy.mjs";

test("1) parseEnvContent le variaveis com aspas, comentarios e export", () => {
  const parsed = parseEnvContent(`
    # comentario
    NTFY_TOPIC="demo-topic-123"
    export NTFY_SERVER=https://ntfy.example.com # inline comment
    NTFY_TOKEN='secret-token'
    AGY_STALL_MINUTES=15
  `);
  assert.equal(parsed.NTFY_TOPIC, "demo-topic-123");
  assert.equal(parsed.NTFY_SERVER, "https://ntfy.example.com");
  assert.equal(parsed.NTFY_TOKEN, "secret-token");
  assert.equal(parsed.AGY_STALL_MINUTES, "15");
});

test("2) stripMarkdown, pickCleanLine e cleanFallbackFromPrompt limpam resumos", () => {
  assert.equal(stripMarkdown("### **Build** `ok` — pronto"), "Build ok — pronto");
  assert.equal(pickCleanLine("---\n## **Testes passaram** com 0 falhas\nLinha 2"), "Testes passaram com 0 falhas");
  assert.equal(cleanFallbackFromPrompt("Finalizar [TASK-42] agora"), "[TASK-42] concluída");
  assert.equal(cleanFallbackFromPrompt("ajustar script"), "Tarefa concluída");
});

test("3) extractTextFromRecord filtra apenas mensagens do agente/assistant e ignora thoughts", () => {
  assert.equal(extractTextFromRecord({ role: "user", text: "nao deve retornar" }), "");
  assert.equal(
    extractTextFromRecord({
      role: "assistant",
      parts: [
        { thought: true, text: "raciocinio interno" },
        { text: "Deploy concluido com sucesso." }
      ]
    }),
    "Deploy concluido com sucesso."
  );
});

test("4) buildToolDecision distingue alertas imediatos (ask_question/ask_permission) de confirmacoes via watcher", () => {
  const q = buildToolDecision(
    { name: "ask_question", args: { questions: [{ question: "Deseja **publicar** agora?" }] } },
    "/workspace/app"
  );
  assert.deepEqual(q, { immediate: true, body: "Deseja publicar agora?" });

  const perm = buildToolDecision(
    { name: "ask_permission", args: { Reason: "Executar comando fora do sandbox" } },
    "/workspace/app"
  );
  assert.equal(perm.immediate, true);
  assert.ok(perm.body.includes("Permitir acesso:"));

  const cmd = buildToolDecision(
    { name: "run_command", args: { CommandLine: "# comentario\nnpm test -- --watch" } },
    "/workspace/app"
  );
  assert.deepEqual(cmd, { immediate: false, body: "Permitir comando: npm test -- --watch" });

  const edit = buildToolDecision(
    { name: "edit_file", args: { Path: "/workspace/app/src/index.js" } },
    "/workspace/app"
  );
  assert.deepEqual(edit, { immediate: false, body: "Permitir edição: src/index.js" });

  assert.equal(formatTargetPath("/workspace/app/a/b.js", "/workspace/app"), "a/b.js");
  assert.equal(formatFirstCommandLine("# ignore\n  git status -sb\nsecond"), "git status -sb");
});

test("5) parseConfirmLogLine detecta surfacing e resposta/aprovacao de confirmacao de ferramenta", () => {
  const surf = parseConfirmLogLine(
    'I1223 15:10:02.123456 999 executor.go:88] Surfacing tool confirmation: "Bash" at step 42'
  );
  assert.deepEqual(surf, {
    type: "surface",
    mm: "12",
    dd: "23",
    hh: "15",
    mi: "10",
    ss: "02",
    toolName: "Bash",
    step: "42"
  });

  const resp = parseConfirmLogLine("I1223 15:10:05.000000 999 ui.go:10] Responding to tool confirmation: stepIdx=42");
  assert.deepEqual(resp, { type: "resolved", step: "42" });

  const appr = parseConfirmLogLine("I1223 15:10:05.100000 999 ui.go:12] Tool confirmation for conversation abc step 42 approved=true");
  assert.deepEqual(appr, { type: "resolved", step: "42" });

  const now = new Date(2026, 11, 23, 15, 10, 10);
  assert.equal(isGlogLineRecent("12", "23", "15", "10", "02", 15000, now), true);
  assert.equal(isGlogLineRecent("12", "23", "15", "09", "00", 15000, now), false);
});

test("6) buildConfirmMessage usa contexto recente da ferramenta e faz fallback apos TTL", () => {
  const now = 1_700_000_100_000;
  const fresh = buildConfirmMessage(
    "Bash",
    "42",
    { pendingTool: { body: "Permitir comando: git push origin main", at: now - 5000 } },
    now,
    60000
  );
  assert.equal(fresh, "Permitir comando: git push origin main");

  const expired = buildConfirmMessage(
    "Bash",
    "42",
    { pendingTool: { body: "Permitir comando: antigo", at: now - 90000 } },
    now,
    60000
  );
  assert.equal(expired, "Permitir execução de comando no terminal (passo 42)");
});

test("7) buildNtfyPayload formata titulo, prioridade e truncamento para leitura rapida no pulso", () => {
  const payload = buildNtfyPayload("decision", "meu-projeto", "**Permitir comando:** `git status`", "meu-topico");
  assert.deepEqual(payload, {
    topic: "meu-topico",
    title: "Decisão pendente · meu-projeto",
    message: "Permitir comando: git status",
    priority: 4
  });

  assert.equal(PROFILES.step.priority, 1);
  assert.equal(PROFILES.done.priority, 3);
  assert.equal(PROFILES.warn.priority, 4);
  assert.equal(PROFILES.decision.priority, 4);
  assert.ok(ERROR_REASONS.ERROR && ERROR_REASONS.MAX_TOKEN_BUDGET_EXCEEDED);

  const longPayload = buildNtfyPayload("done", "app", "a".repeat(220), "meu-topico");
  assert.equal(longPayload.message.length, 150);
});
