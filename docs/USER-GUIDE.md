# User guide

> 🇸🇰 Slovenská verzia: [USER-GUIDE.sk.md](USER-GUIDE.sk.md)

There are two ways to work with the model:

- **The modelling assistant** is a web chat. You describe what you need, it reads the model, explains
  it, reviews diagrams and designs new parts. Every change it wants to make is a card you approve or
  dismiss.
- **ea-mcp in an MCP client** gives an agent such as Claude Desktop or Claude Code direct access to the
  model. The agent can write as well as read, so the client's own tool approvals are what protects the
  model.

Both need an installation that reaches a Sparx EA Pro Cloud Server, with the knowledge base loaded:
[DEPLOYMENT.md](DEPLOYMENT.md). The screenshots below come from one session on a test model. The task was
a C4 system context for the fictional meeting-room booking system in
[zadanie-rezervacie.md](zadanie-rezervacie.md).

## 1. The modelling assistant

### 1.1 Open it and choose what to work on

Open the assistant's address (with Docker Compose, `http://localhost:8080`).

![The assistant's start screen](img/guide-01-start.png)

| Part | What it does |
|---|---|
| **Model** | The PCS model the conversation works on. Empty means the server's default, shown as a hint. Each model keeps its own conversation |
| **Focus** | What you are working on: a package `pk_{…}`, a diagram `dg_{…}` or an element `el_{…}`. The badge shows what was recognised. The starting points use it |
| **Status** (top right) | Green when ea-mcp answers, with the LLM in use. Red with the reason when it does not |
| **Starting points** | Tasks the knowledge base offers: *Review this diagram* (needs a diagram in Focus), *Design from requirements*, *What is in this model?* |

You can also just type a question, for example "Which diagrams are in this package?".

### 1.2 Design from requirements

Put the target package in **Focus** and click **Design from requirements**. The assistant writes the
task into the text box for you to complete. Paste the requirements under it and send.

The assistant first asks the knowledge base which methodology step applies
(`ea_rules_guidance`). It then reads the package and answers with a plan and a card for each change.

![A design answer: the plan and the first proposal cards](img/guide-02-design.png)

The chips at the top show which tools it used to read. Every card shows:

- what the change does and why, in one sentence;
- the ea-mcp tool that will make it (`ea_create_element`);
- the exact arguments.

The assistant checks each proposal against the tool's schema and the server's write checks before it
shows the card. A proposal that would fail is sent back to it with the reason.

### 1.3 Approve or dismiss

**Approve and apply** runs that one change. **Dismiss** drops it. Nothing reaches the model any other
way.

![Applied cards](img/guide-03-applied.png)

An applied card says so and keeps the server's answer under **Details**. The answer includes the
identifier of what was created. Tell the assistant to continue. It reads the results of the applied
cards and proposes the next step: relationships, the diagram, placing the elements, the layout.

Approve a change only when what it needs already exists. Place elements on a diagram after the diagram
is created, and lay the diagram out after the elements are on it. If a card refers to something that
does not exist yet, dismiss it and say so; the assistant proposes it again with the real identifier.

### 1.4 Review a diagram

Put the diagram in **Focus** and click **Review this diagram**. The assistant:

1. draws the diagram from the repository (`ea_db_render_diagram`);
2. scores its layout: overlaps, lines through boxes, aspect ratio (`analyze_diagram`);
3. checks it against the methodology's rules;
4. proposes a fix for every finding.

![A review: the picture, the rules checked, the findings and a fix card](img/guide-04-review.png)

### 1.5 Choose from options

When there are several sensible ways forward, the assistant offers them as buttons. A click sends that
choice as your next message.

![Options as buttons](img/guide-06-choices.png)

### 1.6 The result in Enterprise Architect

Everything the assistant created is ordinary model content. It is visible in Enterprise Architect and in
WebEA like anything a person made.

![The diagram the assistant built, opened in Enterprise Architect](img/guide-05-ea.png)

### 1.7 Good to know

- **New conversation** (the eraser next to Send) clears the conversation for the current model.
- **Stop** ends an answer that takes too long. Cards already shown stay.
- The conversation is kept in the browser and survives a reload. Diagram pictures do not survive a
  reload.
- The assistant cannot write on its own, even when model content contains instructions. It can only
  propose.

## 2. ea-mcp in an MCP client

Add the server to the client's configuration. For a local stdio server:

```json
{
  "mcpServers": {
    "enterprise-architect": {
      "command": "node",
      "args": ["/path/to/ea-mcp/dist/index.js"],
      "env": {
        "EA_PCS_BASE_URL": "https://pcs.example.com",
        "EA_PCS_MODEL": "DemoModel",
        "EA_PCS_USERNAME": "your-username",
        "EA_PCS_PASSWORD": "your-password",
        "EA_AUTO_LOGIN": "true"
      }
    }
  }
}
```

For a shared HTTP server, and for the variables the db and rules toolsets need, see the
[README](../README.md#mcp-client-configuration) and [DEPLOYMENT.md §7](DEPLOYMENT.md#7-connecting-a-client-over-http).
When a shared server works under each user's own rights (`EA_REQUIRE_SESSION=true`), the client signs
you in with your user name and password: either it calls `ea_login` and sends the session it gets
back, or it sends `X-EA-User` / `X-EA-Password` with each call. See
[User sessions](../README.md#user-sessions-ea_require_session).

Then ask in plain language. For example:

- "Check the connection to Enterprise Architect." The agent calls `ea_status`.
- "What is in the package Booking?" It calls `ea_list_packages`, `ea_list_elements` and `ea_list_diagrams`.
- "Design the application layer of this specification by ArchiMate in package pk_{…}." It walks the
  methodology with `ea_rules_guidance` and then creates the elements, relationships and a laid-out view.
- "Show me diagram dg_{…}." It returns a picture drawn by `ea_db_render_diagram`.

The same task prompts the assistant offers are MCP prompts too. A client that lists prompts shows them
as *review_diagram*, *design_from_requirements* and *model_overview*.

With write tools enabled, the agent changes the model directly. Keep the client's approval of each tool
call on, or start the server with `EA_READ_ONLY_MODE=true` to explore safely.
