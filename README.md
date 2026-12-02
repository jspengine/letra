# Letra

## Turn intent into coordinated work

**Letra is a Human + AI Work Orchestration platform.**

It helps people turn an intention into structured, coordinated work performed by humans, AI agents and connected tools — while preserving context, visibility, governance and human oversight.

You should not need to understand models, prompts, agents, orchestration frameworks or infrastructure to get useful work done with AI.

You bring the intent. **Letra organizes the work.**

---

## Why Letra exists

AI is becoming capable of doing increasingly complex work.

But using AI effectively still requires people to make too many technical decisions:

- Which model should I use?
- Which agent should perform the task?
- How should the prompt be written?
- What context does the agent need?
- Which tools should it access?
- When should another agent take over?
- When should a human review the result?
- How do I understand what happened after the work is done?

For technical users, this complexity is manageable.

For everyone else, it becomes a barrier.

And even for experienced engineers, the problem changes quickly when multiple agents, tools, decisions and workflows start working together.

The challenge is no longer only **generating an answer or producing code**.

The challenge becomes **coordinating work**.

That is the problem Letra is designed to explore and solve.

---

## The core idea

A person should be able to start with something simple:

> “This is what I need to accomplish.”

From there, Letra should help transform that intention into an understandable plan of work.

Depending on the situation, the platform can help:

1. understand the goal;
2. break the work into steps;
3. identify the skills or agents required;
4. select the right models and tools;
5. distribute responsibilities;
6. preserve context between participants;
7. execute and monitor the work;
8. request human decisions when they matter;
9. review the result;
10. preserve a traceable history of how the outcome was produced.

The user defines the **intent**.

Letra coordinates the path toward the **outcome**.

---

## Human + AI collaboration

Letra is not based on the idea that humans should disappear from the process.

It is based on the opposite idea:

> As AI becomes more capable, we need better ways for humans and AI to work together.

Some activities can be delegated almost completely.

Others require context, judgment, responsibility or approval from a person.

Letra treats human participation as part of the workflow — not as an exception to it.

This makes it possible to design processes in which agents can operate with autonomy while important decisions remain visible and governable.

---

## More than a chat interface

Chat is a powerful way to interact with AI, but it is not enough to coordinate complex work.

When work involves multiple steps, people, agents and tools, we need more than a conversation history.

We need to understand:

- what is being worked on;
- who or what is responsible for each step;
- what decisions have already been made;
- what context needs to move to the next participant;
- what is blocked;
- what requires human attention;
- what changed;
- and why a particular outcome was produced.

Letra explores a different interaction model: **work as a visible, collaborative system**.

Agents are not hidden behind a single chat window. They can participate as specialized collaborators with responsibilities, context, tools and observable activity.

---

## From intent to delivery

The underlying model is intentionally simple:

```text
Intent
  ↓
Understand
  ↓
Plan
  ↓
Delegate
  ↓
Execute
  ↓
Review
  ↓
Deliver
```

Underneath this flow, Letra can coordinate:

```text
Humans + AI Agents + Models + Tools + Context + Decisions
```

The complexity belongs inside the platform — not in front of the user.

---

## Starting with software engineering

The vision for Letra is broader than software development.

It is intended to eventually help different kinds of people organize and execute knowledge work with AI, including people with little or no technical background.

However, **software engineering is the first domain being used to develop and validate the model**.

There is a practical reason for this.

Software development exposes many of the hardest coordination problems very clearly:

- discovery;
- architecture;
- specification;
- specialized roles;
- dependencies;
- tools;
- execution;
- testing;
- review;
- human approval;
- delivery;
- auditability.

The current Letra workflow explores a software delivery process such as:

```text
Discovery
  ↓
Design / Architecture
  ↓
Specification
  ↓
Human Review
  ↓
Code
  ↓
Code Review
  ↓
Human Review
  ↓
Pull Request
  ↓
Done
```

Different agents can participate throughout this process, for example:

- Discovery
- Product
- Architect
- Backend
- Frontend
- Security
- Reviewer

The goal is not simply to make these agents generate more code.

The goal is to understand how they can collaborate without losing context, responsibility, traceability and architectural coherence.

---

## Beyond engineering

The same orchestration model can eventually support many other types of work.

A marketing professional could say:

> “I need to launch a campaign for a new product.”

A small business owner could say:

> “I need to understand why sales dropped and prepare an action plan.”

A consultant could say:

> “Analyze these documents and prepare a presentation for my client.”

A non-technical founder could say:

> “I have an idea for an application and I want to turn it into a working product.”

The agents, tools and workflows may change.

The underlying problem remains the same:

**turning intent into coordinated work.**

---

## Product principles

### 1. Intent before configuration
The user should begin by explaining what they want to achieve, not by configuring AI infrastructure.

### 2. Complexity should stay behind the interface
Models, routing, prompts, tools and orchestration are implementation concerns whenever possible.

### 3. Humans remain part of the system
Human judgment, approval and accountability should be explicit parts of workflows when needed.

### 4. Context must survive handoffs
An agent should not need to rediscover decisions another agent has already made.

### 5. Work should be observable
People need to understand what is happening, what happened and what needs attention.

### 6. Decisions should be traceable
Important outcomes should preserve the reasoning, interactions and actions that led to them.

### 7. Different work deserves different intelligence
Not every task requires the same model, agent or level of autonomy.

### 8. AI should expand human capability, not create more operational complexity
The platform exists to make sophisticated AI collaboration usable by more people.

---

## What Letra is not

Letra is not intended to be:

- just another AI chat interface;
- only a code generator;
- a collection of autonomous agents without supervision;
- a platform that requires every user to become a prompt engineer;
- a system that hides decisions behind AI-generated output.

The ambition is to create an understandable layer between **human intent** and **AI-enabled execution**.

---

## Positioning

### Category

**Human + AI Work Orchestration**

### Core promise

> **Turn intent into coordinated work.**

### Supporting message

> Coordinate humans, AI agents and connected tools from intent to delivery — with context, governance and traceability.

### Simple explanation

> You bring the intent. Letra organizes the work.

### Portuguese

> **Você traz a intenção. O Letra organiza o trabalho.**

### About the “Mission Control” metaphor

“Mission Control” can be useful as a secondary metaphor, especially when explaining supervision, visibility and orchestration to technical audiences.

It is **not the primary definition of the product**.

The primary idea is broader: Letra coordinates work between people, AI agents and tools.

---

## Current direction

Letra is currently being developed as a real-world exploration of:

- Human + AI collaboration;
- agent orchestration;
- specialized AI agents;
- human-in-the-loop workflows;
- context propagation;
- agent handoffs;
- model routing;
- tool integration;
- observability;
- governance;
- auditability;
- software engineering workflows.

The product will evolve alongside what we learn from building and using it.

---

## Getting started

```bash
npm install -g @letra-ai/cli
cd your-project
letra init
```

`letra init` keeps Letra's data outside your repository, in `~/.letra/workspaces/<name>`, named after the project folder. The project only gets a `.letra-link` file, which points to that folder and is added to `.gitignore`, since it holds a path of your machine. Use `--workspace <name>` to choose another name.

To keep the data inside the project instead, in a `.letra/` folder, run `letra init --local`.

#### Choosing your AI tools

`letra init` generates the instruction files only for the tools you use:

```bash
letra init --tool claude-code                 # one tool
letra init --tool claude-code,opencode        # several
letra init --no-adapters                      # the workspace only, no tool files
letra init --type library                     # web-app (default), cli, library or mobile
```

The valid ids are `cursor`, `claude-code`, `windsurf`, `vscode`, `opencode`, `codex`, `hermes` and `kiro`. Without `--tool`, `letra init` uses, in this order: the agent it is running in (for example, Claude Code), the tools already present in the project, or none. In a terminal, the wizard lets you mark several tools; `--type` only tunes the spec lint thresholds in `config.json`.

`letra init` publishes version 1 of the workflow. Publishing a workflow version is signed: you confirm it at an interactive terminal. Inside an agent, a pipe or a script nothing is published, and `letra flow workflow publish-initial` does it later.

### Who may act: the workflow's policy

The published workflow decides who may create, change, activate, remove and move an item, and with what supervision. No operation refuses an actor by a rule of its own.

- Each stage has a `zone`: `preparation`, `ready`, `flow` or `done` (`todo` and `doing` are still read, as `preparation` and `flow`).
- A stage action (`actions.create`, `update`, `delete`, `activate`, `reorder`), a transition (`transitions[].policy`) or a gate decision (`gate.decisions.<decision>.policy`) may declare `{ actors: [human, agent], agent: on-request | autonomous, presence: none | required }`. Without a declaration, the stage's `actors` applies (`any` or `human-only`).
- `presence: required` needs a signed proof: the CLI asks you to confirm at the terminal, the board signs with your session, and the MCP never signs. A `type: human` gate decision without a declaration means `presence: required`.
- An item enters a `ready` stage only through a transition or decision with `commitment: true`.
- `agent: on-request` records the agent as the actor and you as `onBehalfOf`. Letra checks that `onBehalfOf` is your local identity, but it cannot prove you asked: this guards against mistakes, not fraud.

---

## The long-term question

The question behind Letra is not:

> “How do we make AI produce more work?”

It is:

> **“How do we help people coordinate increasingly capable AI systems to accomplish meaningful work?”**

That is the problem we want to keep exploring.

---

## One-line version

**Letra turns human intent into coordinated work across people, AI agents and tools.**
