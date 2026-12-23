# antigravity-ntfy

![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18%20(Zero%20Deps)-339933?style=flat-square&logo=node.js&logoColor=white)
![ntfy](https://img.shields.io/badge/Push-ntfy.sh%20%2F%20Self--Hosted-00b4d8?style=flat-square)
![Platform](https://img.shields.io/badge/Platform-Linux%20%2F%20WSL2-f59e0b?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-4ef2b8?style=flat-square)

**Notificações assíncronas em tempo real para o Antigravity CLI (`agy`).**  
Integração leve em Node.js (zero dependências externas) que conecta hooks e logs de sessão ao **[ntfy](https://ntfy.sh)**, reduzindo troca de contexto e tempo ocioso em tarefas longas de agentes de IA — com alertas priorizados no celular e no smartwatch apenas quando há decisão pendente, travamento ou conclusão.

<p align="center">
  <img src="docs/preview.png" alt="Fluxo ponta a ponta do antigravity-ntfy: confirmação de comando no VS Code, push prioritário via ntfy no Android e espelhamento no smartwatch" width="820" />
  <br />
  <sub><em>Fluxo completo em execução: confirmação de comando no terminal do VS Code → notificação prioritária via ntfy no Android → espelhamento no smartwatch.</em></sub>
</p>

---

## Destaques & Tipos de Alerta

O `notify-agy.mjs` combina **hooks do `agy`** (`PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`) com dois watchers leves sob demanda (`--watch-confirm` e `--watch-stall`) e um wrapper CLI (`agy-notify`).

| Perfil (`kind`) | Prefixo no Título | Prioridade `ntfy` | Quando Dispara | Comportamento no Celular / Smartwatch |
| :--- | :--- | :---: | :--- | :--- |
| **`decision`** | `Decisão pendente` | **4** (`high`) | Imediato em `ask_question` / `ask_permission`, ou quando o CLI exibe confirmação real de ferramenta (`Bash`, `Edit`, `Write`, `Read`, `mcp_*`) e o usuário não responde dentro do debounce (`1.5s`) | Alerta prioritário com vibração imediata no celular e espelhamento no smartwatch |
| **`warn`** | `Atenção` | **4** (`high`) | Erro de execução (`ERROR`, `MAX_INVOCATIONS`, `MAX_FORCED_INVOCATIONS`, `MAX_TOKEN_BUDGET_EXCEEDED`) **ou** tarefa em segundo plano (`fullyIdle: false`) sem progresso no transcript por `10 min` | Alerta prioritário para identificar falhas ou sessões bloqueadas sem monitoramento manual |
| **`done`** | `Concluído` | **3** (`default`) | Hook `Stop` com sessão finalizada (`fullyIdle !== false`), extraindo automaticamente a última linha limpa da resposta do agente | Notificação padrão com resumo curto (≤ 150 chars) otimizado para leitura rápida |
| **`step`** *(opcional)* | `Em andamento` | **1** (`min`) | Desativado por padrão (`AGY_SEND_PROGRESS_STEPS=false`); pode ser habilitado para updates intermediários (com throttle de 5 min) ou disparado manualmente via `agy-notify step` | Baixa prioridade / silencioso — sem interrupção do fluxo de trabalho |

**O que NÃO dispara ruído:**
- Execuções canceladas ou abortadas pelo usuário (`cancel` / `abort` / `interrupt`).
- Subagentes internos (`rootConversationId !== conversationId`).
- Ferramentas auto-aprovadas pelo sandbox ou respondidas rapidamente antes do debounce (`1.5s`).
- Duplicatas do mesmo passo de confirmação (protegidas por lock atômico `O_EXCL` por `inode + step`).

---

## Formato das Notificações

Os títulos seguem o padrão `<Prefixo> · <projeto>` e o corpo remove formatação Markdown, truncando em até `150` caracteres para exibição limpa tanto no celular quanto em telas compactas de smartwatch:

```text
[PRIORIDADE 4 - HIGH]
Decisão pendente · api-pagamentos
Permitir comando: npm run migrate:prod
```

```text
[PRIORIDADE 3 - DEFAULT]
Concluído · web-dashboard
Testes unitários e build de produção concluídos com 0 erros.
```

```text
[PRIORIDADE 4 - HIGH]
Atenção · deploy-infra
Sem progresso há 10 min: Aguardando resposta do comando terraform apply
```

---

## Arquitetura

### Fluxo Ponta a Ponta (`flowchart LR`)

```mermaid
flowchart LR
    subgraph AGY["Antigravity CLI (Linux / WSL2)"]
        HOOKS["hooks.json (PreInvocation / PreToolUse / PostToolUse / Stop)"]
        CLILOG["cli.log da sessao (/proc/pid/fd)"]
        TRANS["transcript.jsonl"]
    end

    subgraph ENGINE["antigravity-ntfy (notify-agy.mjs)"]
        CORE["Hook / CLI Handler (filtro subagentes + resumo)"]
        CONF["--watch-confirm (poll + debounce 1.5s + lock atomico)"]
        STALL["--watch-stall (watchdog 10m + mtime transcript)"]
        ENV[".env privado (~/.config/antigravity-ntfy/.env)"]
    end

    subgraph PUSH["Entrega Push"]
        NTFY["Servidor ntfy (HTTPS JSON + prioridade 1-4)"]
        PHONE["App ntfy (Android / iOS)"]
        WATCH["Smartwatch (espelhamento no pulso)"]
    end

    HOOKS -->|"stdin JSON"| CORE
    TRANS -->|"ultimos 64 KB"| CORE
    CORE -->|"contexto pendingTool"| CONF
    CLILOG -->|"Surfacing / Responding"| CONF
    CORE -->|"fullyIdle=false"| STALL
    ENV -.->|"NTFY_TOPIC / SERVER / TOKEN"| ENGINE
    CORE -->|"done / warn / decision / step"| NTFY
    CONF -->|"decision (prio 4)"| NTFY
    STALL -->|"warn (prio 4)"| NTFY
    NTFY --> PHONE --> WATCH
```

### Ciclo de Detecção Sem Spam (`stateDiagram-v2`)

```mermaid
stateDiagram-v2
    [*] --> SessaoAtiva : PreInvocation inicia watcher da sessao

    state SessaoAtiva {
        [*] --> Executando
        Executando --> FerramentaPendente : PreToolUse registra contexto (TTL 60s)
        FerramentaPendente --> Executando : PostToolUse (auto-aprovada)
        FerramentaPendente --> DebounceConfirm : cli.log exibe Surfacing tool confirmation
        DebounceConfirm --> Executando : Usuario respondeu em ate 1.5s (skip)
        DebounceConfirm --> AlertaDecisao : Lock atomico (ino + step) -> push prio 4
        AlertaDecisao --> Executando : Confirmacao respondida
    }

    SessaoAtiva --> WatchdogStall : Stop com fullyIdle=false (arma timer 10m)
    WatchdogStall --> SessaoAtiva : Nova atividade ou transcript atualizado (cancela)
    WatchdogStall --> AlertaWarn : 10m sem progresso -> push prio 4

    SessaoAtiva --> AlertaWarn : Stop com erro ou limite de iteracoes/tokens -> push prio 4
    SessaoAtiva --> AlertaDone : Stop com fullyIdle=true -> resumo limpo -> push prio 3
    SessaoAtiva --> [*] : Cancelado pelo usuario (sem push)
```

---

## Instalação Rápida (Quick Start)

### 1. Clonar o repositório
```bash
git clone https://github.com/pablooliveira01/antigravity-ntfy.git
cd antigravity-ntfy
```

### 2. Executar o instalador idempotente
```bash
./install.sh
```

O `install.sh` faz tudo de forma segura e repetível:
- Cria os symlinks `~/.gemini/config/notify-agy.mjs` → `./notify-agy.mjs` e `~/.local/bin/agy-notify` → `./bin/agy-notify` (fazendo backup automático caso já exista arquivo local).
- Cria `~/.config/antigravity-ntfy/.env` (`chmod 600`, fora do Git) a partir do `.env.example` caso ainda não exista.
- Configura `~/.gemini/config/hooks.json` a partir de [`config/hooks.example.json`](config/hooks.example.json) caso não exista (ou preserva seu arquivo atual se já estiver integrado).

### 3. Definir seu tópico privado `ntfy`
Edite `~/.config/antigravity-ntfy/.env` e escolha um nome aleatório difícil de adivinhar:
```bash
nano ~/.config/antigravity-ntfy/.env
```
```dotenv
NTFY_TOPIC=agy-done-seu-sufixo-aleatorio
NTFY_SERVER=https://ntfy.sh
# NTFY_TOKEN=tk_opcional_para_servidor_autenticado
```

### 4. Assinar o tópico no celular (e espelhar no smartwatch)
1. Instale o app **ntfy** ([Android](https://play.google.com/store/apps/details?id=io.heckel.ntfy) / [iOS](https://apps.apple.com/app/ntfy/id1625396347)).
2. Toque em **+** e assine exatamente o mesmo nome definido em `NTFY_TOPIC`.
3. No app do seu smartwatch (ex.: **Zepp**, Galaxy Wearable, Garmin Connect), ative o espelhamento de notificações para o app **ntfy**.

### 5. Validar entrega ponta a ponta
```bash
agy-notify done "Pipeline pronto e validado!" "meu-projeto"
agy-notify decision "Permitir comando: npm run deploy" "meu-projeto"
```

---

## Referência de Configuração (`.env`)

As variáveis são carregadas nesta ordem de precedência (sem sobrescrever variáveis já definidas no ambiente):
1. Ambiente do processo (`process.env`)
2. Arquivo apontado por `AGY_NTFY_ENV_FILE` (se definido)
3. `~/.config/antigravity-ntfy/.env` *(recomendado)*
4. `./.env` na raiz do repositório *(ignorado pelo Git)*

| Variável | Obrigatória | Padrão | Descrição |
| :--- | :---: | :--- | :--- |
| `NTFY_TOPIC` | **Sim** | *(vazio)* | Nome do tópico no servidor `ntfy`. Sem ele, o script não publica e registra `missing_topic`. |
| `NTFY_SERVER` | Não | `https://ntfy.sh` | URL base do servidor `ntfy` (público ou self-hosted). |
| `NTFY_TOKEN` | Não | *(vazio)* | Token enviado em `Authorization: Bearer <token>` para servidores/tópicos protegidos. |
| `NTFY_TIMEOUT_MS` | Não | `5000` | Timeout HTTP (ms) da chamada `fetch` para o `ntfy`. |
| `AGY_CLI_LOG` | Não | Auto-detectado | Caminho manual do log do CLI; se vazio, lê `/proc/<agyPid>/fd` e cai para `~/.gemini/antigravity-cli/cli.log`. |
| `AGY_CONFIRM_POLL_MS` | Não | `1200` | Intervalo (ms) de leitura incremental do `cli.log` pelo `--watch-confirm`. |
| `AGY_CONFIRM_DEBOUNCE_MS` | Não | `1500` | Tempo (ms) de espera antes de disparar o alerta de confirmação, evitando alerta se você aprovar na hora. |
| `AGY_STALL_MINUTES` | Não | `10` | Minutos sem progresso em tarefa background (`fullyIdle: false`) até disparar `warn`. |
| `AGY_STALL_MS` | Não | `AGY_STALL_MINUTES * 60000` | Sobrescreve diretamente o atraso do watchdog de travamento em milissegundos. |
| `AGY_SEND_PROGRESS_STEPS` | Não | `false` | Se `true`, envia alertas silenciosos (`priority: 1`) quando `Stop` ocorre com `fullyIdle: false`. |
| `AGY_PENDING_TOOL_TTL_MS` | Não | `60000` | Tempo máximo (ms) para reaproveitar o texto detalhado do `PreToolUse` no alerta de confirmação. |
| `AGY_DEBUG` | Não | `true` | Ativa ou desativa (`false`/`0`) o log de diagnóstico em JSONL. |
| `AGY_TMP_DIR` | Não | `os.tmpdir()` (`/tmp`) | Diretório para arquivos voláteis de sessão, locks, waiters e estado. |
| `AGY_DEBUG_FILE` | Não | `<AGY_TMP_DIR>/notify-agy-debug.jsonl` | Caminho do arquivo de log JSONL de diagnóstico local. |
| `AGY_STATE_FILE` | Não | `<AGY_TMP_DIR>/notify-agy-state.json` | Arquivo de estado do último envio (usado para throttle e reenvio de fila offline). |

---

## Como Funciona por Baixo dos Panos & Troubleshooting

- **Isolamento por sessão e `conversationId`:**
  - Eventos de subagentes (`rootConversationId !== conversationId`) são ignorados para evitar alertas múltiplos de tarefas delegadas.
  - Cada janela do `agy` recebe um watcher dedicado identificado pelo PID ancestral (`--watch-confirm <agyPid>`), que descobre automaticamente o arquivo `cli-*.log` aberto via `/proc/<agyPid>/fd` e se encerra sozinho assim que o processo do `agy` termina.
  - Watchdogs de travamento (`--watch-stall`) usam hash por `conversationId` + `nonce` e checam o `mtime` do `transcriptPath` antes de alertar — se o agente progrediu, o alerta é cancelado.
- **Deduplicação e fila offline:**
  - Confirmações de ferramenta usam lock exclusivo `fs.openSync(..., "wx")` em `notify-agy-confirm-sent-<inode>-<step>` (limpo automaticamente após 24h).
  - Se um envio via CLI (`agy-notify`) falhar sem rede, o estado fica salvo com `delivered: false` e é reenviado automaticamente no próximo `Stop` em até 10 minutos.
- **Inspecionar o debug local:**
  ```bash
  tail -f /tmp/notify-agy-debug.jsonl
  ```
- **Alertas não vibram ou atrasam no Android / Smartwatch:**
  1. No app **ntfy** (Android), abra o tópico → ícone de sino/configurações → garanta **Prioridade mínima** baixa/padrão e **Uso instantâneo (Instant delivery / WebSocket)** ativo.
  2. Nas configurações do Android, remova o app **ntfy** da **otimização de bateria** (modo *Sem restrições*).
  3. Confirme que o canal de notificações de **High priority (4)** tem som/vibração habilitados — assim `decision` e `warn` sempre passam imediatamente para o relógio.

---

## Desenvolvimento e Testes

```bash
# Verificar sintaxe dos scripts JS e shell
npm run check

# Executar suíte de testes unitários (node:test)
npm test
```

## Licença

Distribuído sob a licença **MIT**. Veja [`LICENSE`](LICENSE) para mais detalhes.
