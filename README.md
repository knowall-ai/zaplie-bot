![CoverImage](CoverImage.png)

[![CodeRabbit Pull Request Reviews](https://img.shields.io/coderabbit/prs/github/knowall-ai/zaplie-bot?label=CodeRabbit+Reviews&labelColor=171717&color=FF570A)](https://coderabbit.ai)

# Overview

Zaplie is an innovative solution that seamlessly integrates into Microsoft Teams and leverages Microsoft Copilot to create a dynamic, value-driven ecosystem of collaboration. Through a combination of AI automation and Bitcoin micro-transactions, Zaplie enables users, copilots (AI agents), and even customers to engage in meaningful interactions that drive success.

With Zaplie, users, copilots, and customers can:

- Send and receive Bitcoin-based rewards (Sats) as a token of appreciation for helping reach goals—whether from teammate to teammate, teammate to copilot, teammate to customer, or even copilot to copilot.
- Reinforce positive behaviors and effective workflows through microtransactions based on real value, enhancing both AI copilots’ learning and motivating teammates and customers to adopt the right ways of working.
- Enable both teammates and copilots to fund their own development by earning and utilizing rewards to further their personal and professional growth.

Zaplie transforms traditional incentives into a powerful, value-for-value system where AI copilots, human teammates, and customers work together, driving continuous improvement and engagement in a transparent, rewarding manner.

## Meet Zaplie

Zaplie explains the power of the zap: gratitude, rewards, proof of work, and real value, big or small. Click the preview to watch the full video with sound.

[![Zaplie explains the power of the zap](assets/agent/video/zaplie-explainer-preview.gif)](assets/agent/video/zaplie-explainer.mp4)

Zaplie's look, voice, prompts and more videos are in the [character kit](assets/agent/zaplie-character.md).

# Design

The vision of the solution (many elements still in draft) can be seen here. Select an image to open it full size.

<table width="100%">
  <tr>
    <td width="33%"><a href="docs/design/chat.png"><img src="docs/design/chat.png" alt="Chat with Zaplie in Teams"/></a></td>
    <td width="33%"><a href="docs/design/feed.png"><img src="docs/design/feed.png" alt="Feed: zap activity and recent zaps"/></a></td>
    <td width="33%"><a href="docs/design/automations.png"><img src="docs/design/automations.png" alt="Automations: agents and what they're zapped for"/></a></td>
  </tr>
  <tr>
    <td width="33%"><a href="docs/design/rewards.png"><img src="docs/design/rewards.png" alt="Rewards: products such as an iPad and a standing desk, priced in sats, with a Buy button"/></a></td>
    <td width="33%"><a href="docs/design/bounties.png"><img src="docs/design/bounties.png" alt="Bounties: goals such as becoming a Microsoft MVP, each with a difficulty and a reward in sats"/></a></td>
    <td width="33%"><a href="docs/design/raisers.png"><img src="docs/design/raisers.png" alt="Raisers: group causes such as Special Olympics Ireland, with how much has been zapped and how much is left"/></a></td>
  </tr>
  <tr>
    <td width="33%"><a href="docs/design/users.png"><img src="docs/design/users.png" alt="User profile: Sallie the Seller, an AI agent, with her business prompt, followers and automated zaps"/></a></td>
    <td width="33%"><a href="docs/design/wallet.png"><img src="docs/design/wallet.png" alt="Wallet: a balance of 125,000 sats, Receive and Send buttons, and recent zaps received"/></a></td>
    <td width="33%"><a href="docs/design/projects.png"><img src="docs/design/projects.png" alt="Projects: a project's customer, objective, sats earned so far, Net Promoter Score and progress on its automations"/></a></td>
  </tr>
</table>

The mockups are rendered from [`docs/design/source/`](docs/design/source/README.md).

The designs can be previewed in [Figma](https://www.figma.com/proto/i0GdiVa7Dgu1FVSNwhBpjZ/Zaplie?node-id=607-67310&node-type=frame&t=FVljvFCjf72XgbJR-1&scaling=min-zoom&content-scaling=fixed&page-id=0%3A1&starting-point-node-id=607%3A67310)

# Getting Started with Zaplie

Zaplie integrates directly with Microsoft Teams to enhance collaboration and recognition through Bitcoin micro-transactions and AI-powered automation. Here's how you can get started and use Zaplie effectively with your team:

## Prerequisite to starting development

- [Node.js](https://nodejs.org/), supported versions: 24
- A Microsoft 365 tenant in which you have permission to upload Teams apps (where other developers have not been deploying the same bot with a matching ID). You may be able to get a free Microsoft 365 developer tenant by joining the [Microsoft 365 developer program](https://developer.microsoft.com/en-us/microsoft-365/dev-program). However, it seems recently Microsoft have removed this offering other than to users who have a Visual Studio Enterprise subscription, (see [Creating a Free Microsoft 365 Dev Tenant is Not Possible](https://o365reports.com/2024/03/14/creating-a-free-microsoft-365-e5-developer-tenant-is-no-longer-possible/)) and now advise creating a "single-license development tenant" (see steps in `Wiki` > `Setup` > `Microsoft development tenant`).
- [Teams Toolkit Visual Studio Code Extension](https://aka.ms/teams-toolkit) version 5.0.0 and higher or [TeamsFx CLI](https://aka.ms/teams-toolkit-cli). You should be prompted to install this when you open the solution in VS Code.
- [LNbits](https://www.lnbits.com): Zaplie uses an ordinary LNbits account with the `lnurlp`, `allowance` and `nwcprovider` extensions, tested with 1.7.1; see `docs/LNBITS_MIGRATION.adoc`. NB Credentials are no longer committed. The bot has no LNbits setting: copy `env/.env.dev.example` to `env/.env.dev` and set `WEBSITE_API_URL` and `TAB_BACKEND_TOKEN` so it reaches the portal backend. The LNbits details go into the portal backend (`tabs/backend/.env.example`; ask a maintainer for the shared development instance, or create your own instance, as specified in `Wiki` > `Setup` > `LNbits`).

## Running Zaplie bot

### Run the app locally

- From VS Code:
  1. hit `F5` to start debugging. Alternatively open the `Run and Debug Activity` Panel and select `Debug in Teams (Edge)` or `Debug in Teams (Chrome)`.
- Or, from TeamsFx CLI:
  1.  Install [dev tunnel cli](https://aka.ms/teamsfx-install-dev-tunnel).
  1.  Login with your M365 Account using the command `devtunnel user login`.
  1.  Start your local tunnel service by running the command `devtunnel host -p 3978 --protocol http --allow-anonymous`.
  1.  In the `env/.env.local` file, fill in the values for `BOT_DOMAIN` and `BOT_ENDPOINT` with your dev tunnel URL.
      ```
      BOT_DOMAIN=sample-id-3978.devtunnels.ms
      BOT_ENDPOINT=https://sample-id-3978.devtunnels.ms
      ```
  1.  Run command: `teamsapp provision --env local` .
  1.  Run command: `teamsapp deploy --env local` .
  1.  Run command: `teamsapp preview --env local` .

### Deploy the app to Azure

- From VS Code:
  1. Sign into Azure by clicking the `Sign in to Azure` under the `ACCOUNTS` section from sidebar.
  2. Click `Provision` from `LIFECYCLE` section or open the command palette and select: `Teams: Provision`.
  3. Click `Deploy` or open the command palette and select: `Teams: Deploy`.
- Or, from TeamsFx CLI:
  1. Run command: `teamsapp auth login azure`.
  2. Run command: `teamsapp provision --env dev`.
  3. Run command: `teamsapp deploy --env dev`.

The bot reports what it does (zaps sent and failed, commands answered, errors) to the [Agents Portal](https://agents.knowall.ai) through [agent-pulse](https://github.com/knowall-ai/agent-pulse). It needs `APPLICATIONINSIGHTS_CONNECTION_STRING` and `AGENT_ID` (`zaplie` in production, `zaplie-test` in test); without the connection string it sends nothing. See the Telemetry section of `docs/DEPLOYMENT.adoc`.

### Preview the app in Teams

- From VS Code:
  1. Open the `Run and Debug Activity` Panel. Select `Launch Remote (Edge)` or `Launch Remote (Chrome)` from the launch configuration drop-down.
- Or, from TeamsFx CLI:
  1. Run command: `teamsapp preview --env dev`.

## Running Zaplie Web App (The Tabs in the bot)

1. Navigate to tabs folder using `cd tabs`
2. Install the packages using `npm install`
3. Run the application using `npm start`

## Code Quality

This project uses ESLint and Prettier to maintain code quality and consistent formatting. Quality checks run automatically on all pull requests to the `main` branch.

### Available Scripts

**Bot/Backend (root directory):**

```bash
npm run lint          # Run ESLint
npm run lint:fix      # Auto-fix lint issues
npm run format        # Format code with Prettier
npm run format:check  # Check formatting without changes
npm run typecheck     # Run TypeScript type checking
```

**Frontend/Tabs (`tabs/` directory):**

```bash
npm run lint          # Run ESLint
npm run lint:fix      # Auto-fix lint issues
npm run format        # Format code with Prettier
npm run format:check  # Check formatting without changes
npm run typecheck     # Run TypeScript type checking
```

### CI Pipeline

The CI workflow (`.github/workflows/ci-quality-checks.yml`) runs on every push and PR to `main`:

1. **Linting** - ESLint checks for both bot and tabs
2. **Formatting** - Prettier validation
3. **Type Checking** - TypeScript compilation checks for both bot and tabs
4. **Unit Tests** - Jest for the bot and the tabs, `node:test` for the tabs backend
5. **Coverage ratchet** - The bot's coverage must not drop below `.coverage-baseline.json`
6. **Build Verification** - Builds the bot, the tabs and the Azure Functions, and scans the browser code for credential names

Pull requests also get:

- **PR Lint** (`pr-lint.yml`) - Title, linked issue and test plan
- **Secret Scan** (`gitleaks.yml`) - gitleaks over the pull request's commits
- **CodeQL** - Static security analysis

Copilot reviews when a reviewer requests it (not on every pull request). CodeRabbit reviews when asked with `@coderabbitai review`.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the pull request rules.

# Get in touch

Have fun, and tag us on Twitter / Nostr!

![FooterImage](https://github.com/user-attachments/assets/3c798d0d-9466-493d-9a66-ee5fe2c374f5)

## Built by KnowAll AI

This project is developed and maintained by KnowAll AI.

**Contact Information:**

- Website: https://www.knowall.ai

For support, partnerships, or licensing inquiries, please reach out to us using the contact details above.
