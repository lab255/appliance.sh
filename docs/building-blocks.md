# Building blocks

**Status: proposal, nothing here is built.** It would add to the public contract
between Appliance and the apps that run on it, which is the owner's to decide.

Building blocks are the SDKs and APIs that Appliance gives to people who build
their own appliances. An app uses them instead of bringing its own database, key
handling or sign-in, and they work the same on the desktop and in the cloud.

They are not [plugins](desktop-ia.md#plugins), which change Appliance's own window.

|              | Building block                       | Plugin                    |
| ------------ | ------------------------------------ | ------------------------- |
| Used by      | An appliance, while it runs          | Appliance's window        |
| Made for     | Whoever uses that appliance          | Whoever uses this desktop |
| Runs         | Inside the appliance, and is limited | In Appliance, unlimited   |
| Travels with | The appliance's bundle               | The person's computer     |

## What an app gets today

| From Appliance           | How                                                                       |
| ------------------------ | ------------------------------------------------------------------------- |
| Packaging and running    | `appliance.json`, manifest v2: a container, a binary, or several services |
| A page people open       | `ui` and `ports`                                                          |
| Files that stay          | `mounts`, as a volume or a folder of the person's                         |
| Reaching the internet    | `network.egress`, host by host, once the person allows it                 |
| Finding its own services | `APPLIANCE_SVC_<service>_URL` in the environment                          |

All of it is declared before the app starts. There is nothing to call while it
runs. `@appliance.sh/sdk` has the manifest's models and a client for deploying: it
is for tools that manage appliances, not for the code in them.

## Proposal

One local API inside every appliance, and a small SDK over it.

```ts
import { models, store } from '@appliance.sh/runtime';

const notes = store.collection('notes');
await notes.put('today', { text });
const reply = await models.chat({ messages: [{ role: 'user', content: text }] });
```

```json
{ "uses": { "store": {}, "models": { "why": "Summarises your notes" } } }
```

- **Declared, then allowed.** `uses` is in the manifest. The person is asked with
  the app's own reason, and the answer is an entitlement like today's, which can be
  taken back.
- **Keys stay outside.** The app never holds one. Appliance adds it on the way out,
  as it does for agents now.
- **The API is the contract, not the SDK.** It is plain HTTP on an address in the
  environment, so any language can use it.
- **The same everywhere.** A block is only added once it works on the desktop and in
  the cloud, or says clearly that it doesn't.
- **An app can do without.** It can ask what it was allowed, and use something else.

### The blocks, in the order to build them

| Block        | Gives an app                                         | Builds on                               |
| ------------ | ---------------------------------------------------- | --------------------------------------- |
| **models**   | AI models, on the person's own account, no key in it | The credential proxy agents use today   |
| **store**    | Records and files that stay                          | Volumes                                 |
| **person**   | Who is using it, without a sign-in of its own        | account.appliance.sh                    |
| **agents**   | An agent that works on a task, in a sandbox          | The agent adapters behind Send          |
| **notify**   | A notification on the desktop or phone               | New                                     |
| **schedule** | Work at a time, also when its page is closed         | New                                     |
| **share**    | Offering something to another appliance, or using it | New. Needs the most thought about trust |

`models` and `store` come first: most AI apps need both, and most of what they need
is there. The credential proxy is on the machine where agents work, though, and
installed apps run on another one, so it has to be brought there and limited per app.

Pages are built with whatever the app likes. Aluminium is offered for apps that
should look at home in Appliance.

### In the Workspace

- New Appliance offers a starting app that already uses the blocks you tick.
- A board shows which blocks its app uses, and what the person will be asked.
- Agents are told about the blocks, so they use `store` before adding a database.
- While you build, the blocks work with your own accounts and separate data.

## To decide

1. **The first two.** Recommended: `models` and `store`.
2. **The package.** Recommended: a new one, `@appliance.sh/runtime`, as the present
   SDK is for managing appliances and brings in much that an app doesn't need.
3. **The manifest.** Recommended: an optional `uses` in v2. Versions of Appliance
   that don't know it refuse such an app, so it needs a clear message there.
4. **Who pays for models.** Recommended: the person who uses the app, on their own
   account, with a limit per app that they set.
