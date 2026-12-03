# Changelog

herdr web ui is versioned with [semantic versioning](https://semver.org/). Each release is a
`vX.Y.Z` Git tag with a GitHub release. Installs update only to releases; commits on `main`
between releases do not reach them. Remote-PC runtime bundles are versioned separately as
`remote-vN` releases.

## [Unreleased]

## [0.5.11] - 2026-11-26

### Added
- `curl -fsSL https://ovis.sh/install.sh | sh -s -- --add --account <id>` (or
  `OVIS_ADD_ACCOUNT=<id>`) adds a new server to your Ovis account with no terminal, as a script or a
  coding agent runs it: the installer runs `ovis add --account <id>` and exits non-zero when the PC
  was not added.
  ([#4520](https://github.com/devswha/ovis/pull/4520))
- `curl -fsSL https://ovis.sh/install.sh | sh -s -- --join-file <file> --account <id>` (or the line in
  `OVIS_JOIN`) joins a new PC to your Ovis account with an invite a device of it made, with no sign-in
  on the PC: once Ovis runs, the installer runs `ovis join` with the line in its environment, never on
  a command line, and exits non-zero unless the PC joined, saying why in one line. Without `--account`
  it runs the join at a terminal, which asks whether the invite's account is yours, and where nobody
  can answer it refuses before installing anything. `--help` lists
  the installer's options.
  ([#4520](https://github.com/devswha/ovis/pull/4520))
- `& ([scriptblock]::Create((irm https://ovis.sh/install.ps1))) -Add -Account <id>` (or
  `OVIS_ADD_ACCOUNT=<id>` before `irm https://ovis.sh/install.ps1 | iex`) adds a Windows PC to your
  Ovis account with no terminal, as a script or a coding agent runs it: the installer runs
  `ovis add --account <id>` and fails when the PC was not added. `-Add` alone runs `ovis add` at a
  terminal.
  ([#4565](https://github.com/devswha/ovis/pull/4565))
- `& ([scriptblock]::Create((irm https://ovis.sh/install.ps1))) -JoinFile <file> -Account <id>` (or
  the line in `OVIS_JOIN`) joins a Windows PC to your Ovis account with an invite a device of it made,
  with no sign-in on the PC: once Ovis runs, the installer runs `ovis join` with the line in its
  environment, never on a command line, and fails unless the PC joined, saying why in one line.
  Without `-Account` it runs the join at a terminal, which asks whether the invite's account is yours,
  and where nobody can answer it refuses before installing anything.
  `-Help` lists the installer's options.
  ([#4565](https://github.com/devswha/ovis/pull/4565))

### Changed
- The one-line installer now ends with Ovis running on a PC where herdr was not running (just
  installed, or stopped): it starts herdr's server headless, and the app with it, and sets up what
  starts herdr again: on a Linux PC used without a desktop the user service `ovis-herdr`, only where
  lingering is on or can be turned on without a password, so herdr starts at boot and keeps running
  after a logout; on a Mac the Mac app's `sh.ovis.herdr-server` LaunchAgent. On a Linux desktop
  (its session, a display manager or a graphical session), without lingering, or with `--no-service`
  (`OVIS_NO_SERVICE=1`) it starts herdr once and sets up nothing, and it removes a service an earlier
  run set up where none is wanted now. The service never stops herdr, a herdr that already runs is left as it
  is, and the guide's Uninstall removes the service. Its last lines say what runs, what starts it
  again, `ovis status` to see it and `ovis stop` to stop it.
  ([#4520](https://github.com/devswha/ovis/pull/4520))
- The terminal no longer runs xterm.js: libghostty draws every pane and answers the program, and
  Ovis's own input layer takes keys, IME, paste and the mouse. Typing, selection, links and
  scrolling work as before.
  ([#4778](https://github.com/devswha/ovis/pull/4778))
- The Windows installer (`irm https://ovis.sh/install.ps1 | iex`) now ends with Ovis running on a PC
  where herdr was not running: it starts herdr's server with no window, and the app with it, in your
  signed-in desktop, also when it runs over SSH or from a coding agent's command, and sets herdr to
  start at your sign-in, the same Startup entry (`Ovis`) the Ovis app for Windows sets. It needs no
  administrator and sets up no Windows service. `-NoService` (`OVIS_NO_SERVICE=1`) starts herdr once
  and sets up no sign-in start. Over SSH with nobody signed in at the PC it starts nothing unless
  given `-Headless` (`OVIS_HEADLESS=1`), which starts herdr without a desktop. A herdr that already
  runs is left as it is.
  ([#4565](https://github.com/devswha/ovis/pull/4565))
- For Codex panes opened by Ovis, chat reflects live model, reasoning effort and Plan mode
  between turns, including after resuming a saved conversation. On a fresh thread, the Plan
  icon can appear only once Codex writes its first session record.
  ([#4789](https://github.com/devswha/ovis/pull/4789))

### Removed
- Ovis no longer ships xterm.js or its addons, and `localStorage["ovis:terminal-engine"]` no
  longer brings the old terminal back.
  ([#4781](https://github.com/devswha/ovis/pull/4781))

### Fixed
- Usage limits and other turn failures in Codex and Claude Code update the pane status and trigger
  enabled error alerts sooner, without repeating the alert when the chat history catches up.
  ([#4800](https://github.com/devswha/ovis/pull/4800))
- On some Android phones (seen on a Galaxy Z Flip6 on Wi-Fi), My PCs said the phone was not
  connected to the internet and refused to open a PC while the network worked, and an opened PC's
  terminal could hold every key. A phone or browser that says it is offline is now checked against
  the account service before a PC opens and on Try again, and a terminal takes keys again once its
  PC answers.
  ([#4810](https://github.com/devswha/ovis/pull/4810))
- The Mac preview app no longer takes over a PC's released Ovis when it reaches that PC over SSH:
  it used to find that Ovis, offer to update it to the newest release of its own channel and, in an
  account add, take it into the preview's test account. It now leaves that Ovis alone, adds no PC
  to its account over SSH and installs no Ovis on another PC.
  ([#4802](https://github.com/devswha/ovis/pull/4802))
- The desktop launcher no longer gives a stopped app's address to the terminal screen or
  tries to approve a device after the desktop server stops listening.
  ([#4801](https://github.com/devswha/ovis/pull/4801))

## [0.5.10] - 2026-11-26

### Added
- On an account with a signed list, adding a PC from a device that is in the list signs the PC
  into the list. The card **Add this PC to your account?** shows a six-digit number that the PC
  shows too: confirm it at the PC, then press **Add**. A card asks for three numbers at most. A
  PC whose QR code is scanned is added without a number, over the session the scan made, and its
  pairing is spent only once this device's own copy of the list holds the PC. An account with no
  list adds a PC as before.
  ([#4642](https://github.com/devswha/ovis/pull/4642))
- In Settings, a PC marked **Not in your account's list yet** offers **Add** with the same number
  once the PC runs a build with lists, and says **Update Ovis on this PC** until then.
  ([#4642](https://github.com/devswha/ovis/pull/4642))
- On an account with a signed list, approving a new device from a device that is in the list also
  signs the new device into the list, and the new device follows the list from the place it is
  handed. When the PC let the device in and the list did not take it, a card says so with the
  reason and **Try again**; while that is not known it says **Not known yet**. An account with no
  list approves a device as before.
  ([#4602](https://github.com/devswha/ovis/pull/4602))
- On an account with a signed list, a device that is in the list shows and opens the account's PCs
  by that list: My PCs, what opens by itself and the new-PC notice go by entries the device checked
  itself, and the account service only says how to reach a PC. A PC the list does not hold stays
  on the screen, marked **Not in your account's list yet**, and opens only on a tap. **I didn't
  add this** and **Remove** put a PC out by an entry the device signs, and the notice says which
  device added the PC. The app signs in to a PC that is pinned to the list with the key the list
  holds for the device, and comes back by itself when a PC pins while it is open. An account with
  no list works as before.
  ([#4622](https://github.com/devswha/ovis/pull/4622))
- A device and the PC it has open now compare their account's signed list and hand each other the
  entries the other lacks: a removal reaches an open PC at once, and one the account service holds
  back reaches a PC as soon as any device of the account opens it. Two different histories of the
  list raise an alarm on both sides, shown on Manage account and My PCs with the way to fix it one
  device or PC at a time.
  ([#4654](https://github.com/devswha/ovis/pull/4654))
- In the Mac app, on an account with a signed list, **Add PC → Ovis relay → Invite a PC** makes an
  invite that adds one PC to the account with no sign-in on that PC: a line that works once and
  ends within fifteen minutes. By default the PC that joins with it asks, and a device of the
  account adds it at one press on the card **Add this PC to your account? (joined with your
  invite)**, offered only where the PC's post carries the line's own signature for that PC (a PC
  and an account service that carry it); otherwise that PC is added with the number, like any PC
  that asks. With **Let the PC join by itself** on, the PC joins with nobody asked, for a PC an
  agent sets up. Open invites show the minutes left and **Revoke**; ended ones say **Expired**,
  **Used**, **Revoked** or **Ended**.
  ([#4648](https://github.com/devswha/ovis/pull/4648))
- A new device that joins its account through a PC that lets devices in by the account's signed
  list is let in by an entry of that list: it brings its card with the join, is handed its place
  in the list, and opens the PC with the key the list holds for it. Its person presses **The
  numbers match** on it, also where the PC takes the number on its own screen. When the list does
  not take it, the screen says why (sign in again on this device, ask again, update Ovis on the
  PC).
  ([#4635](https://github.com/devswha/ovis/pull/4635))
- On such a PC, the card on which a device of your account approves the new device holds
  **Approve** until the new device says that the numbers match, and says what to press there.
  An approval sends nothing more for a device that another device removed from the list while it
  was under way.
  ([#4635](https://github.com/devswha/ovis/pull/4635))
- An account that was in use moves onto its signed list by itself once the account service opens
  the move for it: the first device carries the account's other devices and its PCs in, after
  every PC it knows has let them in for a day, and each other device joins only when its own PCs
  know who started the list. Afterwards every device says once who made the list and what it
  brought in, with Not me on each device and PC; a device that did not join says why. Until the
  service opens it for an account, nothing changes for anybody.
  ([#4652](https://github.com/devswha/ovis/pull/4652))
- A PC in an account that was in use before the account had a signed list follows that list once a
  device it has let in through the account for a day names it in its own session, and only when it
  knows the device that started the list too; it tells a device of its account whom it lets in and
  for how long, so the first device carries only what every PC it knows lets in. The account
  service's switch for moving accounts stays closed, so no account moves yet.
  ([#4650](https://github.com/devswha/ovis/pull/4650))
- On a PC that follows its account's list, a device that hands its place to its account key keeps
  its row, a removal made at the PC follows the device to its new key, and a PC carried in with no
  key gets its keys from a device that asks for its card in its session, or by `ovis add` at the PC.
  ([#4650](https://github.com/devswha/ovis/pull/4650))
- A PC that a person added to its account's signed list can let a new device into the list itself:
  the Allow in the PC's own window, and the digits typed at `ovis approve`, sign the device's entry
  with the PC's own key. The account service places it only while a sign-in of the account has
  claimed that device's key, so the PC alone lets in nobody. A PC that follows no list works as
  before. On a pinned PC, a join that brings no card makes a pairing that opens the PC only once
  the list holds its key. A PC whose Ovis is older than what a device wrote into
  the list lets nobody new in itself and says that it needs an update; a device of the account
  can still allow the newcomer.
  ([#4625](https://github.com/devswha/ovis/pull/4625))
- On a PC pinned to its account's list, a device of the list that may add devices to it (it
  drives, with full power) sees the joins that wait at that PC, is told of them as they come and
  confirm, and allows one from its own app.
  ([#4625](https://github.com/devswha/ovis/pull/4625))
- A device a member allowed on a PC that follows no list is told its place in the account's signed
  list through that PC's introduction.
  ([#4625](https://github.com/devswha/ovis/pull/4625))
- On a PC pinned to its account's list, another PC of the account keeps watching for as long as
  the list holds it, and is put out when the list removes it.
  ([#4625](https://github.com/devswha/ovis/pull/4625))
- A PC that signed a device's entry and got no clear answer from the account service keeps that
  signed entry and sends the same one again, also after a restart, instead of signing another at
  the same place. A gateway error is no longer taken for a refusal: the PC reads the list first.
  ([#4625](https://github.com/devswha/ovis/pull/4625))
- On a PC pinned to its account's list, a device's approval of a join from afar is refused until
  the new device has confirmed its digits (`409 not_confirmed`), and the join keeps waiting.
  ([#4625](https://github.com/devswha/ovis/pull/4625))
- While `ovis add` adds a PC to an account that keeps a signed list, the PC's own Ovis window shows the
  six-digit number too, with **The numbers match** and **Cancel**: the yes can be given there as well
  as in the terminal.
  ([#4644](https://github.com/devswha/ovis/pull/4644))
- Settings → Devices and PCs says why this PC lets no device of your account's list in, or no new
  one, when it does not: in its own words, as `ovis status --json` says it.
  ([#4644](https://github.com/devswha/ovis/pull/4644))
- A PC is added to an account that keeps a signed list by that list alone. `ovis add` shows a
  six-digit number that the device adding the PC shows too; the PC joins only after you say at the
  PC that they are the same (`yes` in the terminal, or `ovis add --confirm <number>` where nobody
  can type) and press **Add** on the device. `ovis join` joins such an account with an invite's
  line, which never leaves the command. A PC the list removed comes back only as a new PC, which
  `ovis add` offers in one confirmed step.
  ([#4630](https://github.com/devswha/ovis/pull/4630))
- A PC can be pinned to its account's signed list. A pinned PC lets its account's devices in only by
  entries that members signed and that it checked itself: the account service can no longer add a
  device to it, take it out of its account or shut out a device it holds, and a device or PC the
  list removed does not come back. It keeps letting in the devices it holds while the account
  service is away. No screen pins a PC yet: a person at the PC names the list at
  `POST /api/account/list/pin`, and the PC pins it once that list holds an entry for the PC's own
  key. A PC that is not pinned works as before.
  ([#4607](https://github.com/devswha/ovis/pull/4607))
- `ovis status --json` says of a pinned PC which list it follows, where it stands in it and, when
  it lets no device of its account in, why and what to do (`list`); and of a PC that cannot read
  its own account state, what it could not read (`problem`).
  ([#4607](https://github.com/devswha/ovis/pull/4607))
- Before a PC joins a signed list, stop every older Ovis that runs on it: one started later
  refuses the PC's account file, but one that was already running can write its old copy of that
  file over the PC's place in the list.
  ([#4607](https://github.com/devswha/ovis/pull/4607))
- A PC in an account that has a signed list of its devices and PCs now reads that list and checks
  every entry itself, beside the snapshot it lets devices in by. It lets nobody in and puts nobody out
  by the list yet: it only writes to its log where the two would decide differently, so the list is
  checked on real accounts before PCs decide by it. The PC keeps its own two keys for the list in
  `account-list-keys.json`, and its own window reads how it follows the list at
  `GET /api/account/list`.
  ([#4594](https://github.com/devswha/ovis/pull/4594))
- For an account with a signed device list, Manage account lists the account's devices from that
  list, and Remove takes a device out for good, with what came in through it where you tick it. A
  notice says when another device let a new one in, and its Not me removes that device. Signing out
  or leaving takes this device out of the list first, Sign out every device takes the others out,
  and a device another one removed forgets its account key.
  ([#4637](https://github.com/devswha/ovis/pull/4637))
- A PC in an account records how long it has let each of the account's keys in
  (`account-witness.json` in the state folder). Nothing decides by it yet: moving an account onto
  its signed list will count a key only where a PC has let it in for a day.
  ([#4606](https://github.com/devswha/ovis/pull/4606))
- Settings → Agents → Let agents call other agents lets an agent Ovis starts on this PC start
  and task the agents it may call. A person's Stop on a called agent's chat holds it against new
  work from its caller until Hand back, the sidebar marks it Stopped, and the caller's menu stops
  every agent it called at once.
  ([#4624](https://github.com/devswha/ovis/pull/4624))
- ACP child agents appear under their parent in the sidebar. Read their conversation, review
  tool edits and send follow-ups in Chat without typing into the keeper terminal.
  ([#4585](https://github.com/devswha/ovis/pull/4585))
- `ovis agent` works in a pane started outside Ovis (`hc run omo`, for one) on Linux: the first call
  asks you on a card to allow that pane, and Settings → Agents lists the panes you allowed, each
  with Remove. Ovis checks with the kernel and herdr-core that the call really comes from that
  pane. The grant ends when the pane closes.
  ([#4640](https://github.com/devswha/ovis/pull/4640))
- An agent that asks another one through Ovis can now start Antigravity (agy) as the helper too, in
  agy's default mode (see the delegated agents line under Changed). Its built-in web search runs
  without asking, and Settings says so.
  ([#4643](https://github.com/devswha/ovis/pull/4643))
- When the phone app carries its own copy of Ovis, a PC that no longer supports that copy shows
  "Update the app" with a button to the app's store page; the app's other PCs still open.
  ([#4557](https://github.com/devswha/ovis/pull/4557))
- `ovis approve` also lets a PC without a screen approve a second device's account join: it asks for
  all six digits the new device shows, and one wrong entry ends that join.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- An agent that asks another one through Ovis can now start Claude Code (through
  `claude-agent-acp`) as the helper, in Claude's default (Manual) mode with your own settings;
  Ovis refuses its automatic and full-access modes (see the delegated agents line under Changed).
  ([#4623](https://github.com/devswha/ovis/pull/4623))
- The Chat's model pill shows a small plan icon while Claude Code is in plan mode, read from its
  transcript and, in a Claude Ovis started, from its hooks. Every other mode shows nothing.
  Where a phone's row is short, the plan chip's step gives way to the icon.
  Switching modes is still done in Claude's terminal (Shift+Tab).
  ([#4666](https://github.com/devswha/ovis/pull/4666))
- An agent that asks another one through Ovis can now start Codex (through `codex-acp`) or the
  Copilot CLI as the helper, each in its default mode with your own settings; Ovis refuses their
  full-access modes and Copilot's allow-all (see the delegated agents line under Changed).
  ([#4631](https://github.com/devswha/ovis/pull/4631))
- An agent can answer its child's clarification questions. If it passes or does not answer within
  30 seconds, the question goes to a person in Ovis. Only people can answer permission requests.
  ([#4721](https://github.com/devswha/ovis/pull/4721))
- Delegated sessions report the harness version checked at launch, including on repeated starts
  with the same key.
  ([#4721](https://github.com/devswha/ovis/pull/4721))
- The desktop app's Settings → About shows the app's version with Check for updates: it checks
  now, shows the download's progress, and offers Restart to Update once the update is ready.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- The desktop app can put the `ovis` command in your terminal: **Settings → About → Terminal
  command → Add the command** links it in `~/.local/bin` on a Mac and Linux (on a Mac also adding
  `~/.local/bin` to the shell profile's PATH once, when it is missing) and puts its folder on the
  user's Path on Windows, with no administrator step. `ovis login`, `ovis status` and `ovis approve`
  then work on the app's own Ovis. An `ovis` another install put there is left as it is.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- The iPhone app adds a PC over SSH, as the Android app does: type user@host on the SSH tab, sign in with the
  phone's own key (or a password once, which registers that key), confirm the PC's host key, and Ovis
  there opens with no relay and no account. Manage, Set up again, Forget host key and Remove work the same.
  A pasted private key must be ed25519 or ECDSA on the iPhone.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- Coding agents started by Ovis on this PC can inspect local sessions and, when enabled, ask a
  local ACP child to do a task. Permission requests still go to people.
  ([#4603](https://github.com/devswha/ovis/pull/4603))
- OmO and pi sessions that Ovis starts get the `ovis-agent` tool too, the way Claude Code, Codex
  and Copilot do: an extension added to that launch only registers it, and nothing in their own
  settings changes.
  ([#4628](https://github.com/devswha/ovis/pull/4628))
- omp started from Ovis asks its shell command approvals through Ovis's card as well: Approve or
  Deny on the card answers the very request it shows, with the whole command, while omp's own
  approval dialog stays in the terminal. A multi-line or long command omp shortens in its dialog
  now gets a real approval card instead of the generic "Waiting for input" one.
  ([#4551](https://github.com/devswha/ovis/pull/4551))
- OpenCode 2's permission requests get their own card: the whole shell command as it will run (with its
  `&&`, redirections and heredocs), the file edit with its patch, the URL or the MCP tool with its input, answered Allow once, Always allow or Deny through OpenCode's
  background service. The card closes when the terminal answers first; an OpenCode whose service is not
  reachable keeps the generic card.
  ([#4515](https://github.com/devswha/ovis/pull/4515))
- **Manage account** shows the start of the account's ID, as `ovis status` does, for
  `ovis add --account`.
  ([#4514](https://github.com/devswha/ovis/pull/4514))
- `ovis join` adds a PC to your Ovis account with a single-use invite that a device signed in to
  the account made, with no sign-in on the PC: `ovis join --invite-file <path>` (or `ovis join -`
  on standard input, or `OVIS_INVITE`). It names the account the invite is for and asks you to type
  `yes`, or checks it against `--account <id>` where nobody can type (a script, a coding agent).
  The invite never leaves the PC: it proves it holds it with a signature.
  A plain invite then waits up to 10 minutes for **Add** on a device of the account, as `ovis add`
  does; an auto invite adds the PC at once. Stopped or not added, it tries to take the PC off the
  account's list again, and says what to do when it could not. `--json` prints one object at the
  end with a named error; most errors have an exit code of their own (`stopped` and `not_added`
  share 1).
  ([#4549](https://github.com/devswha/ovis/pull/4549))
- `ovis status --json` prints what an agent reads: the version, whether Ovis runs, this PC's ID,
  the relay (on, connected), the account it is in and whether it waits for **Add**.
  ([#4549](https://github.com/devswha/ovis/pull/4549))
- In the phone apps (Android and iPhone), a PC that runs Tailscale SSH is added with no key: choose Tailscale SSH
  on the SSH screen, open the check link if Tailscale asks, and the phone goes on by itself.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- Once one PC is added over SSH, the phone apps list the other PCs it knows (its ssh config's hosts, its Tailscale
  login's PCs, the PCs it added), each added in one tap.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- pi and OmO started from Ovis ask their shell command approvals through Ovis's card: Allow once
  or Deny on the card answers the very request it shows, while the agent's own dialog stays in the
  terminal. pi, which runs every command without asking, now asks first when Ovis starts it.
  ([#4536](https://github.com/devswha/ovis/pull/4536))
- In the phone app, a PC in Your PCs that is saved by several ways has an arrow beside its row
  that lists the other ways, each with the whole address it opens; a tap on the row itself still
  opens the PC by the relay.
  ([#4543](https://github.com/devswha/ovis/pull/4543))
- Settings → Memory keeps notes for your agents on this PC, for your account, a project or this PC
  alone: add, edit and remove them, and confirm or discard the ones waiting in its inbox. A note
  that looks like a secret is refused. Only Ovis's own screens confirm a note, though a program of
  the same user holding this PC's access token could do so too. Agents are not given the notes yet.
  ([#4539](https://github.com/devswha/ovis/pull/4539))
- Manage account has **Sign out every device**: after one confirm, every browser and app signed in to the
  account has to sign in again, this one included. PCs stay in the account, and devices paired with a PC
  still open it: the confirm says to cut off a lost device with Disconnect. A sign-in older than ten minutes
  is refreshed first (in place in the phone app, by a new sign-in in a browser), then the sign-out goes on.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- ovis.sh shows the version and date of the release its download buttons give, with a
  "What's new" link to that release's notes, in every language of the home page.
  ([#4426](https://github.com/devswha/ovis/pull/4426))
- Add PC over SSH puts the other PC in your account's signed list when your account keeps one: this
  PC signs the entry that adds it and hands the list over the SSH connection, and that PC follows
  the list from its first moment. No number to compare; an account without a list adds as before.
  ([#4645](https://github.com/devswha/ovis/pull/4645))
- Add PC over SSH can also add that PC to your account, from this PC's own window when it is signed
  in to the account this PC is in: SSH keys only, the host key known or confirmed, and only that
  PC's own Ovis, which then takes the admission itself (Linux and macOS).
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- Dragging a one-pane tab from the tab strip onto another workspace row in the sidebar (on the same
  PC) outlines the target row and moves the tab to that workspace on drop (#4458).
  ([#4475](https://github.com/devswha/ovis/pull/4475))

### Changed
- A PC that follows its account's signed list now answers a device's own request for its entries over the
  session, where the two hold different entries at one place or the device looks for where their histories
  part, so two versions of the list raise the alarm on the device as well as on the PC. It asks a device for
  entries from the last entry a member signed in its copy, so an entry no member signed cannot keep a removal
  from it.
  ([#4651](https://github.com/devswha/ovis/pull/4651))
- Add a connection has no separate Phones and devices tab any more: the Ovis relay and Tailscale tabs
  end in the QR code a phone scans to connect that same way, under one line, "Scan it with the Ovis
  app on your phone". Tailscale shows this PC's Tailscale address with its pairing code (or the one
  step that gives it one).
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- On a PC already in an Ovis account, the Ovis relay tab now shows a QR code too: it opens this PC
  in the Ovis app (or at app.ovis.sh), signs in to that account with the same provider, and asks to
  join the PC as any new device of the account does. It carries no code, key or token.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- The Android app carries the hosted shell (Connect a PC, My PCs and every relay PC's page) and
  serves it from the app at `https://app.ovis.sh` itself, with no network: My PCs opens at once
  offline, with no wait for the hosted screen, and an update keeps the sign-in, keys and pairings
  stored there. A worker the network's copy left behind is cleared on the first start, before any
  page of it runs.
  ([#4558](https://github.com/devswha/ovis/pull/4558))
- The phone app's own copy of Ovis registers no service worker, removes the ones a hosted copy left
  on the phone once, and never reloads to fetch a newer copy. Browsers and the hosted app are unchanged.
  ([#4557](https://github.com/devswha/ovis/pull/4557))
- The phone apps open the hosted Connect a PC screen when no PC is to open: on a first launch,
  after Change PC, and from a PC's Connect a PC, which keeps that PC to go back to. A saved PC
  still opens directly. Picking a PC of the account there makes the hosted app the PC the app
  opens next time.
  ([#4490](https://github.com/devswha/ovis/pull/4490))
- When that screen cannot load (no network, or no answer within about 8 seconds), the app's own
  Connect a PC page comes up instead, with one line saying so and Try again. Tailscale, SSH and
  address PCs open from it as before.
  ([#4490](https://github.com/devswha/ovis/pull/4490))
- Typing `demo` into the hosted screen's address field opens the demo the app carries.
  ([#4490](https://github.com/devswha/ovis/pull/4490))
- The phone apps' own page now holds only what the app alone does, in the hosted Connect a PC
  screen's look, light or dark as the phone is. With no internet it says so, with Try again, an
  address field, QR, SSH and every PC the phone saved in one column; SSH setup and an SSH PC's
  Manage open there from the hosted screen. A build whose first screen is the app's own page
  (`OVIS_APP_HOME=bundled`) keeps its three tabs and sign-in, in the new look.
  ([#4498](https://github.com/devswha/ovis/pull/4498))
- The app's covers while a PC or the hosted screen opens, its SSH setup screen, the launch screen
  on Android and the moment before a page paints take the same colours, so nothing flashes dark
  before a light page.
  ([#4498](https://github.com/devswha/ovis/pull/4498))
- The app's pages name the PC's screen Settings → Devices and PCs → Add a connection, and a PC
  at a Tailscale IP is listed by its whole address rather than "100".
  ([#4498](https://github.com/devswha/ovis/pull/4498))
- The approval card of Antigravity CLI and Hermes's classic CLI shows the shell command as the agent stored it
  in its own database, letter for letter, instead of the lines its dialog wrapped on the screen, whenever that
  dialog shows the whole command; the card still answers by keys, and only while the same request is on the screen.
  ([#4569](https://github.com/devswha/ovis/pull/4569))
- The approval card of gjc, Muse Code, Letta Code, Grok Build and GitHub Copilot CLI shows the shell command
  as the agent wrote it in its own session record, letter for letter, instead of the rows its dialog wrapped on
  the screen, wherever that dialog draws the whole command; the card still answers by keys, and only while the
  same request is on the screen. A Letta dialog that clips its command gets no card: answer it in the terminal.
  ([#4568](https://github.com/devswha/ovis/pull/4568))
- A Claude Code that Ovis starts on Windows now sends its Bash approvals through its own hook too,
  as on Linux and macOS, so a card shows the whole command. A Claude Code older than 2.1.286, or
  one whose version Ovis cannot read, keeps answering its approvals with keys.
  ([#4516](https://github.com/devswha/ovis/pull/4516))
- Plain `ovis` at a terminal on Linux and macOS joins a running herdr-core session in the terminal
  screen (`ovis --session NAME` selects another session). If no core answers, on Windows, or when the
  command's input or output isn't a terminal (a script), it does exactly what `ovis status` does. It
  never asks to start a core; `ovis tui` does.
  ([#4579](https://github.com/devswha/ovis/pull/4579))
- The terminal screen can create worktrees and delete linked checkouts through the local Ovis server.
  ([#4579](https://github.com/devswha/ovis/pull/4579))
- A beta build is made once a day, from the newest commit of `main` whose checks pass, instead of
  after every such commit.
  ([#4434](https://github.com/devswha/ovis/pull/4434))
- Your own messages in Chat (sent, queued, and in the setup guide's preview) now sit on a card
  tinted with the theme's accent and edged in it, so they stand out from the agent's long replies
  and its tool and code cards (#4329).
  ([#4474](https://github.com/devswha/ovis/pull/4474))
- In a Claude Ovis started, a `/compact`, a `/clear` and a skill or custom command sent from Chat are marked done
  as soon as Claude's own hooks say they ran (its PostCompact, SessionStart and UserPromptExpansion hooks), instead
  of waiting for the transcript; a `/compact` that finishes after the next message was sent is still marked done.
  ([#4661](https://github.com/devswha/ovis/pull/4661))
- Claude Code's file writes and edits, web fetches and MCP tool calls in a Claude Ovis started are
  approved through Claude's own permission hook, as its shell commands already were: the card
  shows the file's path with the whole text written or the lines an edit takes out and puts in,
  the address fetched, or the MCP tool's name and arguments, from Claude's request itself.
  ([#4555](https://github.com/devswha/ovis/pull/4555))
- A Claude Ovis started reads DONE as soon as Claude's Stop hook says its turn ended, before the
  screen shows it; a prompt queued under the turn keeps it at work until its own turn ends.
  ([#4555](https://github.com/devswha/ovis/pull/4555))
- A Claude Code that Ovis starts on this PC sends its Bash approvals to Ovis through Claude Code's
  own permission hook, over a socket only your account can open. When the terminal's Bash dialog
  shows that very command, the approval card shows it whole, however the pane wraps it, and the
  card's Yes or No goes to Claude as the hook's answer instead of keys. Everything else still
  answers with keys, and the terminal's own dialog stays usable: the card's other options, an
  alert's answer buttons, a command too long for the card or with characters it could not show as
  they are, a Claude started outside Ovis, and Claude on Windows.
  ([#4480](https://github.com/devswha/ovis/pull/4480))
- A Codex started from Ovis on herdr-core runs on its own app server, with the real Codex screen
  on it: its command approvals reach the card as data, showing the whole command as Codex runs it
  and the folder it runs in, and whichever answers first, the card or the terminal, closes the
  other. Codex starts as before, with its approvals read from the screen, on Windows, on another
  machine of the core, on herdr, with a Codex version not checked yet or launch options Ovis does
  not know, and when its server does not come up.
  ([#4560](https://github.com/devswha/ovis/pull/4560))
- In a Codex pane Ovis started, Chat now switches to Plan mode with `/plan` through Codex itself
  instead of typing it, and offers `/plan` in the command list again.
  ([#4674](https://github.com/devswha/ovis/pull/4674))
- Picking an option on a Codex question card answers it through Codex's own server, with no keys, in a
  Codex pane Ovis started on that server; a question answered from the terminal or another device is
  not answered again.
  ([#4667](https://github.com/devswha/ovis/pull/4667))
- A Codex pane Ovis started on Codex's own server shows its context as the server reports it, without
  waiting for the session file, and the model Codex moved a turn to when it reroutes one.
  ([#4660](https://github.com/devswha/ovis/pull/4660))
- My PCs rows no longer carry Forget, so long names keep the row to themselves and end in an
  ellipsis. The ⋮ menu's Forget PCs shows Forget on each PC you can forget until Done, and
  forgetting the PC in use asks once more. A PC you paired that is on now says On, and tapping
  the PC in use goes back to it.
  ([#4500](https://github.com/devswha/ovis/pull/4500))
- Signed out, the Ovis relay tab says what an account gives and that Tailscale and SSH need no
  sign-in. With Tailscale off on the phone, the Tailscale tab keeps its address field under Open
  Tailscale, so a home network address can still be typed.
  ([#4500](https://github.com/devswha/ovis/pull/4500))
- Add a connection's SSH tab always ends in Portal's row: where Portal is not installed, too old or
  has no access token, one line says so with a link to the guide. Its ssh config buttons leave out
  git forges (github.com, gitlab.com, bitbucket.org, codeberg.org and hosts that go to them), and
  Add by address says in one line where that PC shows its code.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- Add a connection, the phone app's Connect a PC and app.ovis.sh have three tabs: Ovis relay,
  Tailscale and SSH. Direct is gone with its same-Wi-Fi address line. SSH puts user@host first,
  then Add by address, a text link to another PC's https address and its code, the ssh config and
  saved PCs, the addresses the phone app saved before (Saved addresses, Connect and Forget), and
  Portal as one row at the bottom where the PC has it. This PC's six-digit pairing code is under
  Ovis relay, as Pair with a code.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- Settings → Devices and PCs → Manage account now disconnects a lost phone or browser from every PC
  of the account, removes an offline PC from the account whatever its age, and keeps Delete
  account at the bottom.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- Delegated agents start in their own default modes and use your usual settings. Any installed
  version can be tried, and Ovis still blocks full-access starts and shows requests as one-time
  approval cards.
  ([#4721](https://github.com/devswha/ovis/pull/4721))
- Agents can now call eligible agents on this PC by default. You can turn off individual agents
  or switch back to look-only in Settings. Existing choices are kept.
  ([#4672](https://github.com/devswha/ovis/pull/4672))
- The sidebar adds the account's other PCs by itself, one at a time, in the hosted app and the
  phone app too, with nothing to press. Where a PC of the relay is shows only as the dot beside
  its name, its words a tooltip: a pulsing dot while it connects, a faded name with a grey dot
  when it is off, and none once it is connected. The approval is asked on the account's devices,
  not in the sidebar; a PC a member declined is not asked again until the account lists it anew,
  and one that failed for a passing reason is tried once more when the window comes back.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- A PC that admitted this one only to watch (another PC of the account joined through it) is
  marked View only, and a device paired with it keeps its own link to it, where it can drive.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- A PC of the relay that is off no longer shows Check again: the server keeps trying it.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- Change PC is gone from the sidebar and from Settings' list: the sidebar lists every PC. The
  hosted app no longer lists a PC that is being added twice, as a group and as a link.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- With agent calls enabled, a verified local herdr-core pane can start another agent without a
  separate confirmation. Permission requests from the child still go to a person.
  ([#4679](https://github.com/devswha/ovis/pull/4679))
- app.ovis.sh opens signed out on Connect a PC with the same three tabs as the phone apps and the
  desktop's Add a connection, Ovis relay, Tailscale and SSH, instead of a sign-in first: the
  sign-in is in the Ovis relay tab beside Pair with a code, and Tailscale and SSH each open a
  PC's address. Start without signing in is gone; the PCs this browser paired are listed under the
  tabs.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- Usage no longer lists a Hub account that is turned off in the Hub as an account that could not
  be reached; it is listed again once it is turned on.
  ([#4481](https://github.com/devswha/ovis/pull/4481))
- The iPhone and iPad app carries the hosted shell (Connect a PC, My PCs and every relay PC's page)
  and serves it from the app, with no network: My PCs opens at once offline, and an update to those
  screens comes with the app. Its pages moved to an address of the app's own, so after this update
  the app asks you to sign in once more, and a PC paired without an account needs pairing again;
  PCs opened at an address, over Tailscale or over SSH stay as they are.
  ([#4563](https://github.com/devswha/ovis/pull/4563))
- The composer's mic is off by default: turn it on in Settings → Chat → Microphone button. A device
  that saved its settings before keeps the choice it saved.
  ([#4545](https://github.com/devswha/ovis/pull/4545))
- In the phone app, a PC saved by more than one way (the relay and its Tailscale address, say) is
  one row in My PCs, tagged with each way. A row with the relay always opens by the relay. When
  opening fails and the PC has another saved way, the error offers to open that address. In
  Forget PCs each way is a line of its own: one this screen can forget has its own Forget, and a
  PC of your account or one added over SSH says so instead. A PC saved before this update joins
  its row the next time its page opens.
  ([#4511](https://github.com/devswha/ovis/pull/4511))
- In My PCs' Forget PCs, a PC that cannot be forgotten there says why in Forget's place: a PC of
  your account, or a PC added over SSH. While the account cannot be read, no PC is called on or
  off by the account's last word.
  ([#4511](https://github.com/devswha/ovis/pull/4511))
- A PC's address in My PCs is never cut off: it moves under the way tag when it does not fit. A PC
  saved by several ways shows no address on a phone.
  ([#4511](https://github.com/devswha/ovis/pull/4511))
- In an OmO pane, Chat now sets `/efforts <level>` through OmO's own control socket instead of
  typing it. A level OmO does not offer is typed as before, so OmO says why.
  ([#4676](https://github.com/devswha/ovis/pull/4676))
- On a desktop browser, My PCs and Add a PC stand side by side: the list on the left scrolls on
  its own, and the Ovis relay, Tailscale and SSH tabs stay open on the right. Past eight PCs, My PCs
  has a search by name and, on a desktop, All, On and Off chips. Pairing with a code is one small
  line that opens its field, in the phone app beside Scan a QR code; a code that does not work stays
  in the field to correct.
  ([#4492](https://github.com/devswha/ovis/pull/4492))
- In the phone app, opening a PC by its Tailscale, SSH or other address says it is opening, with
  Cancel, and stays in view when you go on to Add PC; an open the app never answers ends after
  25 seconds and says so. A failed open now explains why (off, out of reach, not Ovis, a Tailscale
  address while Tailscale is off) instead of the app's raw error. A saved Tailscale PC tapped while
  Tailscale is off offers Open Tailscale at once.
  ([#4492](https://github.com/devswha/ovis/pull/4492))
- Connect a PC on the hosted app is now one screen: My PCs lists every PC this phone can open, the
  relay's and the ones saved by a Tailscale address or SSH, each with its way and whether it is on,
  with Add PC at the bottom for the Ovis relay, Tailscale and SSH tabs. More → Connect a PC inside a
  PC opens the same list, that PC marked In use now, and a PC is no longer labelled Needs approval.
  ([#4487](https://github.com/devswha/ovis/pull/4487))
- In an OpenCode 2 pane, Chat now runs `/compact` and OpenCode's own commands (`/init`, `/review`,
  your custom commands) through OpenCode itself instead of typing them, so text left in OpenCode's
  input box no longer gets mixed in. Other commands are typed as before.
  ([#4670](https://github.com/devswha/ovis/pull/4670))
- A watched OpenCode 2 pane whose service Ovis already follows now shows a permission card, and closes
  it after an answer from the terminal, as soon as OpenCode announces it rather than on the next
  half-second check.
  ([#4658](https://github.com/devswha/ovis/pull/4658))
- On OpenCode 2, a `/compact` sent from Chat is marked done when the compaction it started ends, instead of staying
  "sent"; a compaction OpenCode starts by itself, or one that was already running, does not count, and one that fails
  leaves it as it was.
  ([#4668](https://github.com/devswha/ovis/pull/4668))
- The `ovis` command speaks like the coding-agent CLIs: `ovis login` adds the PC to your account (and
  opens its sign-in page in the browser on a desktop), `ovis logout` takes it out again after a typed
  yes, `ovis approve` answers the devices waiting to pair and `ovis pair --relay` shows the relay's
  code. `ovis status` also names the account and the relay. The old names (`add`, `link`,
  `link --code`, `pair --approve`) keep working.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- `ovis login` is laid out as `codex login` is: 1/2 Sign in (the browser opens on a desktop; over SSH
  or with `--no-browser`, the address and code to type), 2/2 Let this PC in, and how to check or undo it.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- `ovis logout` says plainly that it cuts off every device of the PC, code-paired ones too, and takes
  the PC off the account's list of PCs with the PC's own proof.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- On Windows, the installer puts an `ovis` command on your PATH.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- `ovis tui` opens Ovis's own terminal screen, built into Ovis: there is no separate program to
  build any more, and `OVIS_TUI_BIN` is no longer used (it says so once). It still shows
  herdr-core's terminals with herdr's keys from your herdr config, on Linux and macOS. With no
  herdr-core running it asks `Start it? [Y/n]` at a terminal instead of only exiting. It draws like
  herdr's own screen: herdr's help that scrolls and filters (`prefix+?`), its small menu, its Go to
  picker of every terminal (`prefix+g`), its right-click menus, and on a narrow window herdr's
  layout and switcher. It adds copy mode with search and copy hints (`prefix+[`) and a lock that
  sends every key to the pane (`ctrl+alt+g`) ([docs/tui.md](docs/tui.md)).
  ([#4544](https://github.com/devswha/ovis/pull/4544))
- Command palette's Recent section now shows up to eight recently visited panes, not counting the
  selected one (up from 3), and stores nine so the selected pane does not take a row (#4035).
  ([#4471](https://github.com/devswha/ovis/pull/4471))
- In the phone app and at app.ovis.sh, a sign-in made there days ago adds a PC with one press: Add on
  a PC's card and Add and pair prove the sign-in with the key it registered instead of asking to sign
  in again. On a PC's own page, in the desktop app, or for a sign-in made from a pairing screen, an
  old sign-in is still asked to sign in again, as before.
  ([#4546](https://github.com/devswha/ovis/pull/4546))
- The card of a PC that asks to join your account shows its system and roughly where it asked from,
  and how many minutes are left. Once the time runs out it says to start again on the PC, and offers
  No only. No works however long ago you signed in.
  ([#4546](https://github.com/devswha/ovis/pull/4546))
- The phone apps open on Connect a PC with the desktop's three tabs, Ovis relay, Tailscale and
  SSH, instead of a sign-in first: the sign-in is in the Ovis relay tab, Tailscale lists the PCs
  this phone opened on the tailnet (on Android, Tailscale turned off shows Open Tailscale alone),
  and SSH takes SSH's user@host, a PC's https address behind Add by address, and the addresses this
  phone opened before as Saved addresses.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- On a phone, More names the account signed in to the Ovis app (it opens the account in Settings)
  above Sign out.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- A device that drives a PC over the relay (the hosted app at app.ovis.sh, the phone app) can now add the
  account's other PCs to that PC, so every PC of the account can show all of them.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- A PC added from another PC of the account lets that PC only watch it: the other PC's devices can see
  it through that PC but cannot type, change or add PCs there until each device is told apart. PCs
  added before keep the access they had.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- Relay connections now stay on the relay: a PC no longer moves them to a direct same Wi-Fi or
  Tailscale connection, or listens on those addresses for one, unless you turn on Direct connection
  under Settings → Devices and PCs → More settings → Devices and access, so after this update it is
  off on every PC where you had not turned it on yourself.
  ([#4543](https://github.com/devswha/ovis/pull/4543))
- Add a connection's Ovis relay tab, in this PC's own window signed in to its account, lays its top
  out as the Tailscale tab's: the account QR code, the six-digit pairing code beside it on a press, then
  the other PCs this PC can reach (its Tailscale login's PCs and its ssh config hosts) with Add,
  which opens Add PC for that host to add it to your account over SSH; a PC already in your account
  says so. A field at the foot takes a PC not in the list.
  ([#4518](https://github.com/devswha/ovis/pull/4518))
- The Tailscale tab lists each PC once, however many ssh config aliases reach it, and takes a PC
  not in the list in a field at its foot.
  ([#4518](https://github.com/devswha/ovis/pull/4518))
- **Remove** in Manage account now takes the PC out of the account for good, also a PC that was
  added by pairing a device: once it is online again, the account's devices no longer open it, and
  devices paired with the PC itself still do.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- A PC that was added to an account in one press before this release stays in that account after
  the update, once the account service confirms that add. Until the service answers, the account's
  devices are told the PC could not reach the account, and devices paired with the PC itself keep
  working. Only a PC the account had removed, or that a device merely listed again, is added again
  at the PC: the account's devices show **Add this PC to your account again** for it.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- After a restart, a device paired with the PC itself no longer waits when the PC can read its
  account but cannot confirm its own place in it.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- The server uses a third to a half less CPU while several terminals print busily: the replay kept
  for a late joiner no longer re-encodes its whole tail on every chunk of output.
  ([#4534](https://github.com/devswha/ovis/pull/4534))
- The sidebar's Setup: N left row opens a checklist of the setup parts instead of the whole setup
  guide: each part left opens its own setting (a new workspace, Add a connection on the Ovis relay
  tab, alerts), and the done ones are ticked.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- The hosted app and the phone app open an online PC by themselves: the one used last, else the
  next saved PC that answers, also when the one a launch opened turns out off. The front page shows
  only when no PC is online, with Check again.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- When the open PC goes away (switched off, gone from the relay), the app moves to another saved PC
  that answers, without asking. Typed drafts stay unsent.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- Either may also pick an account PC this device was never paired with, once the PC has checked in
  with the account, its first 24 hours have passed, and no "added before you joined" notice for it is
  still open here.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- The agent inbox opens from **Inbox** beside the Settings gear at the sidebar's foot, with a badge
  counting the sessions waiting for you. The sidebar's head keeps only the Ovis mark: on a phone the
  open drawer's header names the PC and workspace instead of the pane's agent and name, and its Ovis
  mark closes the drawer.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- On an account with a signed list, **Sign out every device** now says that this device keeps its
  place in the list (signed in again, it opens your PCs with no Allow) and that **Disconnect** on its
  own row takes it out too, also when it is the only device in the list.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- Desktop split view now draws each half's tab strip in the same browser-style tab row as a
  single pane, with shell icons, an active-tab close button, and a More overflow menu (#3290).
  ([#4467](https://github.com/devswha/ovis/pull/4467))
- Add PC over SSH says where an add to your account's signed list stopped and what to do next (add
  that PC with the number it shows, update Ovis there, or add it again to finish), and never shows a
  reply for another PC or account as Added.
  ([#4649](https://github.com/devswha/ovis/pull/4649))
- Add a connection's Tailscale tab never asks for a terminal: Open with Tailscale has this PC run
  `tailscale serve` itself and then shows the phone QR code, Tailscale off opens the Tailscale app
  (macOS, Windows), Get Tailscale links to the download for this PC's system, and the tab moves on
  by itself once Tailscale is on. The command shows only when Tailscale refuses the serve.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- Settings → About → Anonymous usage counts, the ovis.sh FAQ and the privacy policy now name the
  daily counts' panes per kind of agent by who started them, the agents' versions and the way
  answers to agents went.
  ([#4665](https://github.com/devswha/ovis/pull/4665))
- The anonymous daily usage counts also say, per kind of coding agent, how many panes the Ovis
  server started and how many were started otherwise, the agents' versions (major.minor only, for
  Claude Code, Codex and OpenCode), and how the day's answers to agents went (through the agent's
  own channel, as keys for a card read from its record or off the screen, or at the terminal), as
  ranges. Settings → About → Anonymous usage counts shows them under What is sent.
  ([#4663](https://github.com/devswha/ovis/pull/4663))
- Pairing two account PCs no longer requires matching digits. A member can allow watch access
  after their app verifies the requesting PC against their own completed account pairing.
  ([#4435](https://github.com/devswha/ovis/pull/4435))

### Removed
- app.ovis.sh no longer has the account overview page. Old links to it open the app.
  ([#4435](https://github.com/devswha/ovis/pull/4435))

### Fixed
- A phone or browser that reaches a PC through the account no longer shows a red
  "/api/machines failed (403)" card at the top of the sidebar: the PC answers its PC list with
  this PC alone, as the terminal connection already does, and a PC from before this fix keeps
  sending the list over that connection without the card.
  ([#4485](https://github.com/devswha/ovis/pull/4485))
- On a PC that follows no account list, `ovis approve` no longer says a device "is let in" when a
  block on that PC keeps it out: it says the device is not let in until the block is lifted, and
  an up-to-date device says the PC keeps it out for now instead of "Nobody approved this device"
  (an older app still shows that generic message).
  ([#4779](https://github.com/devswha/ovis/pull/4779))
- Settings → Devices and PCs now lists a device that reaches the PC through your account, tagged
  "Through your account", with its own rename and Revoke. The PC's own window also shows a "new
  device" notice when such devices get in, one notice for the devices let in together, and takes it
  back if they are removed again.
  ([#4513](https://github.com/devswha/ovis/pull/4513))
- Manage account offers **Remove** for a PC the account's signed list holds whether it is on or off,
  through the same confirm and fresh sign-in; the confirm says it then comes back only as a new PC.
  On an account with no list, only a PC that is off is offered it, as before.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- A PC row that the account's list does not hold yet and that posted no keys no longer only says to
  update Ovis on it: it says it is added from that PC (`ovis add`, or Add this PC to my account
  there), and that an Ovis older than 0.5.10 is updated first.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- A PC's sidebar says in the page's language why it did not add another PC of the account. A PC that
  refuses before asking anyone (most often one no device of the account was paired at, so nobody
  there may approve) is no longer said to be maybe out of the account: the row says that only a
  device of the account paired with that PC can let another PC in there.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- A row of the account's PCs that said **Sign in again** clears once the page is signed in to that
  account again, and that PC is then added as the others are, with no reload.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- Through a PC's page, the account's other PCs, and a PC added to this app that keeps not answering
  through the relay, no longer read **Switched off**: nothing answering in time does not say a PC is
  off (it may be on another relay, or busy). They read **Can't reach the PC: it may be off**, and a PC
  whose answer was kept away otherwise (the relay unreachable from that PC, a PC that began and did
  not finish) reads **Can't reach the PC**. The check waits 15 seconds for an answer, as a device
  does, instead of 10.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- An agent started over ACP no longer fails now and then to start on a busy PC, or refuses the task
  it was started with as busy: Ovis hands it over only once it has read everything its keeper said.
  ([#4671](https://github.com/devswha/ovis/pull/4671))
- Linux and macOS server installs and desktop apps now carry the ACP keeper. If the keeper is
  unavailable, the server and its terminals still work.
  ([#4601](https://github.com/devswha/ovis/pull/4601))
- `ovis add` says what to press only once the PC said how its account adds it. On an account that
  keeps a signed list it no longer prints **Press Add on a device of your account** first: until the
  PC answers it says that it asks, then **Compare a number with a device of your account** with the
  reason, or the one-press step where the account keeps no list.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- An Antigravity (agy) timer of up to 24 hours keeps its turn waiting until it is due even with a
  command running beside it, instead of letting go after 30 minutes.
  ([#4685](https://github.com/devswha/ovis/pull/4685))
- A pane that switches from Antigravity to Grok while its session is being looked up no longer
  shows the Antigravity session's background tasks.
  ([#4685](https://github.com/devswha/ovis/pull/4685))
- Antigravity question cards wait for write-in text to appear before submitting and no longer
  submit a draft with different spacing or mistake indented terminal output for a question footer.
  ([#4730](https://github.com/devswha/ovis/pull/4730))
- Antigravity Chat recovers when a ledger is rewritten in place, retries a refresh when the ledger
  is replaced during the read, and no longer shows a fresh greeting for a missing ledger with
  recorded history or for a deleted presence lock the process still holds.
  ([#4730](https://github.com/devswha/ovis/pull/4730))
- Antigravity usage on Linux shows a locked desktop keyring when the stored sign-in is unavailable.
  ([#4292](https://github.com/devswha/ovis/pull/4292) by @Haeminway1)
- Chat no longer goes blank for an Antigravity (agy) session that has run for a day or two: Ovis
  reads its conversation database up to 256 MiB instead of stopping at 64 MiB.
  ([#4680](https://github.com/devswha/ovis/pull/4680))
- Antigravity (agy) Chat mode now reads the model and reasoning effort from `transcript_full.jsonl`
  (`Model Selection` settings changes and `PLANNER_RESPONSE.model`) when the live terminal status
  row is unavailable (such as on `herdr-core` or a scrolled terminal).
  ([#4468](https://github.com/devswha/ovis/pull/4468))
- Antigravity (agy) Chat mode now attaches matching consecutive `GENERIC` tool outputs directly to
  their `PLANNER_RESPONSE` tool calls instead of emitting duplicate `Tool output` rows for every
  call.
  ([#4468](https://github.com/devswha/ovis/pull/4468))
- On herdr-core, an Antigravity CLI (agy) turn that ends on an artifact or plan for review ("Approve plan")
  no longer shows an Enter/Esc card that refuses a typed reply: the pane is at rest, and the composer's
  message goes to agy's input box.
  ([#4326](https://github.com/devswha/ovis/pull/4326) by @jimbb)
- Send now on a working Antigravity CLI (agy) sends the message at once (agy's alt+m) instead of
  leaving it in agy's own queue until the turn ends.
  ([#4325](https://github.com/devswha/ovis/pull/4325) by @jimbb)
- A PC that took its keys in your account's list while you took a while to confirm the number no
  longer refuses the first device it allows: it waits the moment the account service asks and
  sends the same entry again.
  ([#4750](https://github.com/devswha/ovis/pull/4750))
- The card that asks a device of the account to approve a new device names the PC the request came
  through by the account's name for it when this device opens that PC through the account, not by
  the start of its id.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- On Android, pasted RSA and ECDSA PEM keys now open with non-ASCII OpenSSH passphrases.
  ([#4684](https://github.com/devswha/ovis/pull/4684))
- In the phone apps, SSH from the hosted Add a PC opens the SSH setup right over that screen: Back
  or Cancel returns to it as it was, instead of to the app's own page.
  ([#4501](https://github.com/devswha/ovis/pull/4501))
- Offline with a saved PC, the app says it cannot connect to the internet instead of blaming the
  PC, and no error page shows a raw network error code; when the hosted app itself did not open,
  it is not called "this PC".
  ([#4501](https://github.com/devswha/ovis/pull/4501))
- The sign-in buttons of a build whose first screen is the app's own page read "Continue with
  Google" and "Continue with Apple", as the hosted screen does.
  ([#4501](https://github.com/devswha/ovis/pull/4501))
- Answers to Grok's and Muse's approval cards are no longer refused as changed while the agent's timer ticks.
  ([#4568](https://github.com/devswha/ovis/pull/4568))
- Refusing a GitHub Copilot CLI or Letta Code approval from its card now refuses it: the card presses
  Esc for their "No, and tell … what to do differently" row, which neither takes as a typed number.
  ([#4678](https://github.com/devswha/ovis/pull/4678))
- A Grok Build approval card can be refused: it offers Grok's own "No, reject" row instead of Esc,
  which in Grok moves to the scrollback and leaves the approval waiting.
  ([#4678](https://github.com/devswha/ovis/pull/4678))
- `ovis approve` (and `ovis add`'s wait for a first device) on a PC pinned to its account's signed
  list no longer says "is let in" for a join from an Ovis older than 0.5.10, which that PC cannot
  let in: it approves nothing and says to update Ovis on that device, then ask to join again. The
  PC's own window says the same, with no Allow or number field for that join, and so does a
  member's approval card on another device, where Approve approves nothing for it either.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- `ovis add --approve` asks about the device that adds the PC as that device shows it: the number is
  typed there (or compared), then its last three digits here, as the PC's own window asks. It used to
  say to approve only if the device's screen showed the number, which that device shows only once
  it was typed.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- A file that could not be attached says why on the note's own line, and an answer with no words
  names its HTTP status.
  ([#4612](https://github.com/devswha/ovis/pull/4612) by @Danipulok)
- A device that came in when its account moved onto a device list now forgets its copy of that
  list when it signs out, leaves the account or is removed, as every other device does.
  ([#4753](https://github.com/devswha/ovis/pull/4753))
- An unsent answer in a prompt card moves with its pane to another workspace, so it is no longer
  offered under the pane's old ID after herdr restarts; newer text typed in another tab is kept.
  ([#4472](https://github.com/devswha/ovis/pull/4472))
- On desktop, the composer's context ring can be reached by keyboard; its focus shows how much
  context is left and the token counts.
  ([#4472](https://github.com/devswha/ovis/pull/4472))
- The times in Recover unsent text keep counting while the dialog stays open.
  ([#4472](https://github.com/devswha/ovis/pull/4472))
- A Codex `$` skill is no longer kept from "No command matches" by a hidden `/` command of the
  same name.
  ([#4472](https://github.com/devswha/ovis/pull/4472))
- An event from another pane no longer draws every message of the open conversation again, which
  made typing in Chat stutter on a phone while other panes were busy.
  ([#4567](https://github.com/devswha/ovis/pull/4567))
- Chat no longer suggests plan, permission, model or effort commands whose results it cannot show.
  Commands labeled Terminal are still listed, and commands typed by hand still work as before.
  ([#4639](https://github.com/devswha/ovis/pull/4639))
- Chat keeps your reading position when you return from another tab, workspace, or the terminal,
  including when you were reading an earlier page.
  ([#4439](https://github.com/devswha/ovis/pull/4439) by @yulong-ge)
- Chat drops Stop's second Escape when the turn ends or a new immediate send starts, without interrupting Stop when a follow-up is held or queued.
  ([#4728](https://github.com/devswha/ovis/pull/4728))
- Chat reads Claude Code's experimental Code Mode, where the model's calls are JavaScript a REPL tool
  runs: a REPL call shows its script's output once it arrives instead of `(dispatched #N)`, Code Mode's
  Poll calls are no longer rows of raw event markup, and each call a script made shows its own output.
  ([#4390](https://github.com/devswha/ovis/pull/4390) by @nocstah)
- A Claude Code Bash approval that Ovis started Claude for is built from Claude's own request:
  the whole command and Claude's words, also when the dialog says "This command requires
  approval" or is taller than the pane. Two requests for the same command each get their own card.
  ([#4523](https://github.com/devswha/ovis/pull/4523))
- A long command in an approval card wraps inside the card instead of running out past its edge.
  ([#4523](https://github.com/devswha/ovis/pull/4523))
- Chat finds a Claude pane's default conversation store even when the Ovis server was
  started with a different `CLAUDE_CONFIG_DIR`.
  ([#4727](https://github.com/devswha/ovis/pull/4727))
- A Chat message queued for a Claude Code session whose own turn has ended while its teammates or
  background agents keep working is sent at that rest again, as typing in its terminal would be,
  instead of waiting under "Next turn" until all that work is over. Claude Code reports such a
  session as working and writes no turn end of its usual kind then; its answer, and its Stop hooks'
  summary where it runs any, now mark the rest.
  ([#4484](https://github.com/devswha/ovis/pull/4484))
- A stop in Claude Code (Esc) shows in the chat as one quiet "Stopped" line where the turn stopped,
  not as a message from you reading `[Request interrupted by user]`.
  ([#4466](https://github.com/devswha/ovis/pull/4466) by @nocstah)
- Clear a Send now copy when an Ovis-managed Codex server acknowledges that request or records
  its message ID. A matching line from another terminal no longer counts as confirmation.
  A stale copy already cleared by that transcript receipt is not sent again after a bridge restart.
  ([#4478](https://github.com/devswha/ovis/pull/4478) by @christso)
- Codex chat recognizes complete formatted progress messages while tools are running and keeps
  their verified conversation connection when subsequent tool output scrolls the message away.
  ([#4252](https://github.com/devswha/ovis/pull/4252) by @chung-song)
- Codex Chat no longer falls back to the previous conversation when an older thread could be
  open and the terminal does not show which conversation is current.
  ([#4727](https://github.com/devswha/ovis/pull/4727))
- A Codex pane Ovis started on Codex's own server no longer counts a subagent's finished turn as the
  end of its own turn.
  ([#4660](https://github.com/devswha/ovis/pull/4660))
- On a phone, a model name cut to its shortest steps out of the message box's model pill again, so
  the context ring after it is drawn whole instead of cut.
  ([#4160](https://github.com/devswha/ovis/pull/4160) by @Yoonwoo-Ha)
- Retrying an unchanged chat draft after a brief disconnect no longer enters it twice.
  ([#4641](https://github.com/devswha/ovis/pull/4641))
- A PC added from the unconfirmed-PC notice shows in Your PCs at once, without a reload, and a
  sign-in that cannot add it there no longer shows the warning about a typed code beside the line
  that says to add it with the number on the PC.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- A PC added to your account with a sign-in code is no longer stuck unconfirmed when your only
  other device is a phone: a signed-in phone or browser asks to add it (Add / No), naming it only by
  the name it gave itself, for ten minutes after it was listed; an older one offers Remove from my
  account. No removes it from the account, and an added PC is new for 24 hours like a one-press add.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- Add a connection scrolls on every tab, the Mac app's window included, with its header and tabs
  kept in place. The Tailscale tab shows the phone's QR code and code above its list of PCs, and
  a PC an ssh config names by its Tailscale IP is listed by its Tailscale name, the IP beside it.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- On iPhone, Back from My PCs to a PC page no longer leaves it reconnecting for good: a page
  brought back from the browser's page cache connects again.
  ([#4500](https://github.com/devswha/ovis/pull/4500))
- Copilot Chat no longer opens a possibly stale session from a lone marker when the retained logs
  start after launch and no longer name the active session.
  ([#4727](https://github.com/devswha/ovis/pull/4727))
- Shortening a Copilot log in place without a matching rotation no longer revives an older
  session from that log.
  ([#4727](https://github.com/devswha/ovis/pull/4727))
- Chat reads the foreground session from Copilot's `--ui-server` again with Copilot CLI 1.0.113
  and later, which speak protocol 4. Panes on an older CLI (protocol 3) keep their Chat; any other
  version uses Terminal.
  ([#4133](https://github.com/devswha/ovis/pull/4133) by @YuuuXie)
- On herdr-core, opening or switching terminals groups the initial history into larger updates,
  reducing visible scrolling to the newest rows.
  ([#4768](https://github.com/devswha/ovis/pull/4768))
- A parent agent can stop a child it started even after its delegation permissions are reduced.
  ([#4673](https://github.com/devswha/ovis/pull/4673))
- Decline on a PC's request to join the account now refuses it: the PC is taken off the account for
  every device and is not added, and its Settings says another device declined it; the PC asks
  again only when Add this PC to my account is pressed again.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- A macOS staging preview opens its own profile and connects to staging without a launcher script.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- Add PC, opened from the relay tab's list of PCs in this PC's own window, offers Add it to my
  account again: it read the hosted app's account service, which a PC's own page does not have.
  ([#4530](https://github.com/devswha/ovis/pull/4530))
- On a phone with Tailscale off, opening a PC by its other saved Tailscale address from a relay PC's
  failure card shows Turn on Tailscale with Open Tailscale, instead of doing nothing.
  ([#4530](https://github.com/devswha/ovis/pull/4530))
- Add a connection no longer shows six pairing digits nobody asked for after Add this PC: a code the
  setup guide's QR code made shows there only once Get a pairing code was pressed in that sheet.
  ([#4530](https://github.com/devswha/ovis/pull/4530))
- Chat does not press Enter when an agent menu appears after the fallback paste. It asks the user
  to check the terminal before trying again.
  ([#4726](https://github.com/devswha/ovis/pull/4726))
- A new account's first phone can now open the PC it just added: the PC's own window shows a card with
  the number to compare and Allow / Decline, and the phone says which PC to press Allow on, instead of
  "cannot take this device yet".
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- On a PC in an account, a device paired by QR code or code that waits for this PC's screen now shows in
  the PC's own window with its fingerprint and a button that opens the confirm page, where it is approved.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- With Step 2 off, a PC no longer takes the rows and pairings of another PC's state folder left
  beside its own: a device paired to that other PC is not let in here.
  ([#4647](https://github.com/devswha/ovis/pull/4647))
- A question Gajae Code asks with its ask tool shows on its card whole and in its own Markdown,
  instead of its last line as the question and the lines above it in a plain box under it. The
  card is only rebuilt when the session's one open ask call is the selector on screen.
  ([#4581](https://github.com/devswha/ovis/pull/4581) by @najy97)
- Chat no longer confirms Grok's Send now in minimal mode just because the queue count is not drawn.
  ([#4726](https://github.com/devswha/ovis/pull/4726))
- An iPhone photo saved as HEIC or HEIF is attached as a JPEG, which the agents can read.
  ([#4611](https://github.com/devswha/ovis/pull/4611) by @Danipulok)
- On herdr-core with hc 0.1.21, a chat message to a Claude Code that was typed at a shell prompt is
  no longer refused with "Claude Code's input box in the terminal may not be empty" while the box
  shows only Claude's grey tip or suggested prompt. hc 0.1.21 paints the shell's lines before the
  full-screen program's screen, and Ovis read the shell's last line into that screen's top row, so
  its colors never matched the screen. Every full-screen program there, whether a shell started it
  or it is the terminal's own, is again read without history, so Ovis no longer makes hc scroll it
  to read its history (#3128).
  ([#4323](https://github.com/devswha/ovis/pull/4323) by @nocstah)
- On a herdr-core server the page reads an agent's input row from the attach on, not only once the
  agent draws again: herdr-core's attach paint begins by ending a synchronized update that never
  began (`CSI ? 2026 l`), which no longer makes the page wait for a whole synchronized frame. Chat's
  note that a command's screen (Codex's `/model` list) is still open in the terminal shows again.
  ([#4491](https://github.com/devswha/ovis/pull/4491) by @nocstah)
- A workspace of another PC's herdr-core machine (one added with `hc machine add`) that sits on a
  linked git worktree is drawn under its repository's row, as on this PC's own core. git is asked
  on that machine through the core; those worktrees are only drawn, never opened or removed from
  here.
  ([#4438](https://github.com/devswha/ovis/pull/4438) by @ybaha)
- On herdr-core, a tab with no name of its own takes its agent's session title again: a tab the Herdr
  app named after its agent's program ("Claude Code") counts as unnamed, as in the app, and a tab's
  number no longer counts an app tab with no terminals left, so the strip no longer reads either as a
  name someone gave the tab.
  ([#4314](https://github.com/devswha/ovis/pull/4314) by @todor-a)
- Recognize Hermes panes, approval cards, and native conversations when the official POSIX installer launches its CLI, and confirm that Hermes started.
  ([#4784](https://github.com/devswha/ovis/pull/4784))
- An HTML page drawn from a PC (an agent's report or chart) shows again in the hosted app at
  app.ovis.sh: Pages answered the page's frame with a redirect to an address that carried the
  app's own policy, which refused the frame's script, so the page stayed blank.
  ([#4564](https://github.com/devswha/ovis/pull/4564))
- In the phone app, the hosted app's SSH tab takes SSH's user@host: it opens the app's own SSH
  screen with that login filled in, as the connect screen's SSH field does. A browser shows no SSH
  there, and Add a PC's SSH no longer fails on the hosted page.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- Inbox rows behind slow panes get another chance to show their last words in smaller batches.
  ([#4724](https://github.com/devswha/ovis/pull/4724))
- **Invite a PC** (Add PC → Ovis relay) is now offered on every device that may write the account's
  signed list, in the phone apps and in the hosted app in a browser. Before, it was drawn only in a
  build no shipped app ran, so no invite could be made for `ovis join`. A PC's own window, which
  makes no invites, now says where to make one.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- In the iPhone and iPad app, a page shown in a frame inside a PC's page (a dev server's page in
  the web panel, a file's page with its scripts on) can no longer ask the app to open or forget a
  PC, change its alerts or start a sign-in.
  ([#4563](https://github.com/devswha/ovis/pull/4563))
- In the iPhone app the status bar's clock and icons stand out on the page under them: dark on a
  light theme, light on a dark one, and they follow a theme change at once. They were light on
  every PC and on the hosted Connect a PC screen, so invisible on a light theme.
  ([#4497](https://github.com/devswha/ovis/pull/4497))
- A PC that joined an account's signed list by an invite no longer offers `ovis approve` for a
  device that asks to join it, which it cannot let in: it says to allow that device on another
  device of the account, and asks for no six digits.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- `ovis join` with an invite that the account's signed list does not hold as open (revoked, used,
  run out, or made before the list) says so in words, as `invite_invalid`, instead of printing the
  account service's code (`invite_not_in_list`).
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- The "a new device joined" notice now waits on the PC until someone sees it: a window of that PC opened
  later (the desktop app, localhost, or app.ovis.sh through the relay) still shows it, also after a
  restart, until one window dismisses it, which clears it everywhere. The new device itself never
  sees a notice about its own join.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- Asking to join a PC whose Ovis cannot reach the account service now says that the PC is on but could not
  reach your Ovis account, within seconds, instead of "Machine offline" or that the PC takes no devices.
  The PC still lets no device in that it cannot check with the account.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- Kimi Code panes on Windows show their native conversation and keep it while the pane's own Kimi process is idle.
  ([#4285](https://github.com/devswha/ovis/pull/4285) by @nobyArdor)
- Chat no longer mistakes Kilo's earlier message for an unsent draft across a blank screen row.
  ([#4728](https://github.com/devswha/ovis/pull/4728))
- Chat recognizes a private-use glyph typed in the terminal and a lone inverted character in Letta.
  ([#4728](https://github.com/devswha/ovis/pull/4728))
- A large Codex edit (an exec script over about 1.3MB) shows its file summary in Chat again, and
  scripts over about 120KB no longer stall the server for tens of milliseconds while it is read.
  ([#4517](https://github.com/devswha/ovis/pull/4517))
- An interrupted Letta Code approval no longer sends a failure alert when a different approval ends.
  ([#4727](https://github.com/devswha/ovis/pull/4727))
- A PC that follows its account's signed list names the list's devices in its own Devices list as
  the list names them (opened with the key to the names it was given), with their kind, instead of
  "Device · Browser" for each, also on a PC just added to the list, with no restart, and for devices
  named before that PC came into the list. A name it cannot open stays "Device", and a name a person
  gave a row at the PC is kept.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- A device asking to join through a PC that joined the account by an invite, approved at that PC,
  is told that this PC lets nobody into the account's list itself and to approve it on another
  device of the account, instead of only "could not add it. Ask to join again."
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- `ovis logout` can read the local account on a server protected by `OVIS_TOKEN`.
  ([#4773](https://github.com/devswha/ovis/pull/4773))
- A pane opened while its program waits at a password prompt shows the masked input again on a slow
  device: the prompt drawn before the terminal's renderer finished loading is now read once it has.
  ([#4785](https://github.com/devswha/ovis/pull/4785))
- A device approved by another device can finish joining after the PC's account-list rate limit
  resets. The number comparison for adding a PC also waits long enough for that limit to reset.
  ([#4774](https://github.com/devswha/ovis/pull/4774))
- On a phone, More → Connect a PC on a PC page of the hosted app opens Add a PC again: the menu's
  own step back as it closed cancelled the load, or brought the PC page back right after it.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- On a phone, Back from Add a PC opened by More → Connect a PC while a terminal peek was up lands on
  the PC page, and one more Back leaves it, instead of taking two presses.
  ([#4482](https://github.com/devswha/ovis/pull/4482))
- A PC that came into its account's signed list as the account moved, with no key of its own in it
  yet, no longer says it joined by an invite when it is asked to approve a device: `ovis approve`,
  the asking device and an add over SSH say what it is and that `ovis add` on that PC gives it its
  keys. `ovis add` there now does that, by the number compared with a device of the account,
  instead of saying the PC is in an account already.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- Such a PC's own window offers **Add this PC to my account's list**, and a device of the account
  offers Add for it in Manage account and My PCs once it asks for its keys: the number both show
  gives it its keys, after which it can let a new device in.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- A device that a PC keeps out by a block on that PC is no longer told that it was not added to
  the account: `ovis approve` and the device say that the PC keeps every device newer than the
  blocked one out until the block is lifted, and where to lift it.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- Moving a pane that has already resumed work no longer sends a stale question alert.
  ([#4724](https://github.com/devswha/ovis/pull/4724))
- Keep an open question's alert when a moved pane's new status or roster arrives before the move.
  ([#4790](https://github.com/devswha/ovis/pull/4790))
- With no internet on the phone, My PCs says so in one line with Try again instead of blaming the
  account service, keeps listing the PCs of your account it showed last, and a tapped PC says to
  connect first rather than that its name was not found. The list reads everything again once the
  network is back.
  ([#4509](https://github.com/devswha/ovis/pull/4509))
- On a phone, a long PC name in My PCs gets the whole first line: the In use now, On and Off words
  move to the second line, beside the way tag.
  ([#4509](https://github.com/devswha/ovis/pull/4509))
- A device that signs in to your account is named after its browser and system ("Chrome
  (Android)", "Ovis app (iPhone)") in the new-device notice and the account's lists, instead of
  "Device 9". Devices already named stay as they are.
  ([#4506](https://github.com/devswha/ovis/pull/4506))
- The new-device notice no longer says "Two-step sign-in not confirmed": most sign-ins never report
  two-step, so the line alarmed without anything to do. It still names the sign-in method when the
  account knows it, and still says when two-step is set.
  ([#4506](https://github.com/devswha/ovis/pull/4506))
- A PC added to your account less than 24 hours ago (by `ovis add`, the Mac app's add over SSH or
  one press) opens when you press **Ask to join** on its page: the device signs in through your
  account first, as for any other PC of the account, and asks the PC to let it in only when that is
  refused. Before, the press always asked the PC, so a PC with no screen could not be opened for a
  day. It still never opens without that press, and keeps its **New PC** mark and
  **I didn't add this**.
  ([#4531](https://github.com/devswha/ovis/pull/4531))
- On a phone, **Ask to join** on a PC added to your account less than 24 hours ago now asks that PC
  to let the device in when it does not let it in through your account. Before, the page went back
  to My PCs and asked nothing, so nobody could open such a PC from a phone.
  ([#4540](https://github.com/devswha/ovis/pull/4540))
- "Not me" on a new device's notice is kept by the account service too, so a PC that was off also
  blocks that device and its sign-in ends. The block named the device by the PC's own count of
  the devices it let in, which the account service refused whenever that count ran apart from
  the account's.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- When the account service does not take a "Not me" block, the device no longer asks you to block
  again from the same device, which cannot work. It now says that a PC that was off may still let
  that device in, and to block it from an older device or use Sign out every device.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- An answer to an OmO question that did not wait no longer shows the `[Answer to question …]` line
  or internal `[The user's …]` label blocks OmO wraps around it in the chat, as OmO's own screen
  shows the answer inline.
  ([#4473](https://github.com/devswha/ovis/pull/4473) by @Yoonwoo-Ha)
- An OmO that Ovis started stays RUN while it waits to retry a request the model provider failed,
  instead of reading DONE with a failure alert at the first failed attempt, and reads DONE (or
  failed) once OmO answers or gives up. A retry that shows nothing for over a minute still reads
  DONE, as before.
  ([#4659](https://github.com/devswha/ovis/pull/4659))
- OmO chat keeps finding conversations in folders crowded with artifacts and session sidecars.
  ([#4727](https://github.com/devswha/ovis/pull/4727))
- On herdr-core, Ovis gives pending OpenCode session saves time to finish on orderly shutdown.
  ([#4727](https://github.com/devswha/ovis/pull/4727))
- An OpenCode 2 sign-in made with `opencode auth login`'s device or browser flow is now listed as a
  signed-in account, with its Go limits when the account has Go, instead of "No accounts signed in".
  ([#4749](https://github.com/devswha/ovis/pull/4749) by @josephdburdick)
- Chat shows assistant replies, reasoning and tool calls from OpenCode 2.4 sessions.
  ([#4609](https://github.com/devswha/ovis/pull/4609) by @iyuzhang)
- Stopping a pane's agents now reports children that were still opening when Stop began, even if
  they become ready before the result comes back.
  ([#4786](https://github.com/devswha/ovis/pull/4786))
- `ovis add` (and `install.sh --add`) no longer stops after 30 seconds waiting for a relay that a PC
  signed in on the link page cannot bring online. After the sign-in it names the account that signed
  in and its PCs, asks you to type `yes`, then waits up to 10 minutes for **Add** on that PC's card
  in Ovis on your phone or another PC, comes online and says **Added**. `--account <id>` checks the
  account instead of asking, and is needed where the command does not run in a terminal (a script,
  a coding agent). On Ctrl+C or after the 10 minutes it tries to take the PC off the account's list
  again, and says what is left and what to do.
  `ovis add --qr` keeps the QR code.
  ([#4514](https://github.com/devswha/ovis/pull/4514))
- **Add this PC to your account?** adds the PC with any fresh sign-in of the account, a Google
  sign-in without two-step included, instead of saying to add it with the number. It says when the
  account added as many PCs as it may in a day, and to press No for a code someone else gave you.
  ([#4514](https://github.com/devswha/ovis/pull/4514))
- A PC with no screen can now let in a phone that asks for six digits when it first opens the PC after
  `ovis add`. Only the PC itself may accept that request, and `ovis approve` used to skip it and say no
  device was waiting. Now `ovis approve` names the device, its account and when it asked, and lets it
  in once the six digits it shows are typed. `ovis add` at a terminal goes on after "Added." and asks
  for those digits itself, ending as soon as the phone opens the PC without them; without a terminal it
  says to run `ovis approve`.
  ([#4532](https://github.com/devswha/ovis/pull/4532))
- `ovis <command> --help` only prints the command's help: `ovis stop --help` no longer stops Ovis,
  and a flag a command does not take (`ovis login --aprove`) is refused instead of ignored.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- `ovis --version` prints the version of the Ovis that runs.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- `ovis add --account <id>` on a PC already in another account no longer reports success: it
  fails, names that account by the start of its id, and says to run `ovis logout` first. The same
  account still ends with exit 0.
  ([#4549](https://github.com/devswha/ovis/pull/4549))
- **Add this PC to my account** in the PC's own window now adds the PC to an account that keeps a
  signed list. It asks the PC to start the add by the list first, as `ovis add` does: the phone's
  row offers Add, both screens show the number, and the window confirms it. Before, the window
  waited with no end and the phone said to update Ovis on the PC. Stop waiting gives the add up,
  an add that ends says why, and an account service that does not answer is said as such.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- A terminal you click on a PC no longer falls back to a phone's size a moment later when the
  phone had just opened the same pane: a window in use that learns late whether herdr can attach
  no longer asks for its own size again.
  ([#4444](https://github.com/devswha/ovis/pull/4444))
- Queued Pi messages, including a new workspace's first message, stay held if the original session cannot be confirmed.
  ([#4728](https://github.com/devswha/ovis/pull/4728))
- A signed-in phone that opens straight into one PC of the account now sees a second PC that asks
  to join from its own Settings: a row names it as it named itself, with Allow, which opens that
  PC's page to add it with the number its screen shows, and Decline. The Ovis relay tab also shows
  the new-PC card for a PC added in one press, with its one-tap removal.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- On a phone, More → Pane and tab stays available and its commands still work when the keyboard closes and the tab row comes back.
  ([#4783](https://github.com/devswha/ovis/pull/4783))
- On a phone, a pane picked from a split tab's list while you were typing takes the typing: its field
  is focused, so the keyboard comes back on the pane now shown. Before, the focus stayed on the list's
  button and the keyboard stayed down until you tapped the field again.
  ([#4145](https://github.com/devswha/ovis/pull/4145) by @truth0530)
- A JPEG or HEIC photo is shrunk to at most 2048 pixels a side before it uploads, so it uploads
  much faster, without its location, device and date. If the browser cannot redraw a JPEG but
  can read its markers, only JFIF, its color profile and valid orientation are kept alongside
  the image. If neither works, or a HEIC cannot be redrawn, the original file is sent unchanged.
  ([#4738](https://github.com/devswha/ovis/pull/4738) by @Danipulok)
- On Chromium, later phone sheets clear their entries even when the browser finished an earlier
  sheet's Back without notifying Ovis.
  ([#4724](https://github.com/devswha/ovis/pull/4724))
- A phone sheet no longer overwrites another pane's address when its return from Back fails.
  ([#4724](https://github.com/devswha/ovis/pull/4724))
- Widening Settings with a confirmation open keeps the confirmation and the current Settings page.
  ([#4724](https://github.com/devswha/ovis/pull/4724))
- OmO's permission dialog shows as a card with its own options on herdr-core, where it showed
  only as a generic "Waiting for input" card.
  ([#4536](https://github.com/devswha/ovis/pull/4536))
- A chat message to Pi with pasted tabs (text copied from a table) no longer leaves a second bubble
  waiting under the sent one: Pi records a tab as four spaces, and the bubble now matches it.
  ([#4333](https://github.com/devswha/ovis/pull/4333) by @ricardofelixb)
- A message sent to Pi that Pi recorded with different text (a notice typed into its box before
  Enter, pasted tabs, a trailing backslash) no longer leaves it and every later message in that chat
  on "waiting for transcript": a plain send whose text no record has takes the next new record.
  ([#4374](https://github.com/devswha/ovis/pull/4374) by @ricardofelixb)
- With pi-powerline-footer, a chat send to Pi while it works no longer joins text already typed in
  Pi's input box: the box is recognized with the turn's spinner in its border, so the send waits
  with the usual notice.
  ([#4334](https://github.com/devswha/ovis/pull/4334) by @ricardofelixb)
- System dictation and IME commits that bypass React's change handler stay in the Chat draft
  and the Terminal input line.
  ([#4456](https://github.com/devswha/ovis/pull/4456) by @yulong-ge)
- Live terminals no longer fall back to a mirrored view when the PC's Node takes more than 3 seconds
  to answer its first start (a cold disk right after boot) and the Rust PTY host is not there.
  ([#4756](https://github.com/devswha/ovis/pull/4756))
- A workspace drag queued behind a failed move can recover the order after the PC restarts.
  ([#4724](https://github.com/devswha/ovis/pull/4724))
- Relay and direct LAN uploads larger than 3 MiB (such as phone camera photos over ~2.3 MB whose
  JSON request body arrives as one chunk) no longer fail with `resource_exhausted` / "Relay request
  failed": `HttpStream.sendBody` now slices each chunk to one `HTTP_DATA` frame at a time (#4476).
  ([#4479](https://github.com/devswha/ovis/pull/4479))
- A phone that keeps reconnecting to a PC no longer says "Reconnecting…" forever: after ten seconds the header
  says "Turn on Ovis on the PC" when the relay has nobody there for it, or "Can't reach the PC" when no relay
  answers, and goes on reconnecting.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- A signed-in device that a PC of its account does not let in, and never let in (a sign-in the
  account does not count yet, such as one without two-step), is offered the PC's join instead of
  being told it was removed from that PC.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- **Ask again** on the line that says a device was removed from a PC asks that PC to let it join,
  at once. It used to open the PC by the account's key again, which brought the same line back.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- The join a sign-in's launch asked, refused by the PC before anybody was asked (a PC not in the
  account yet, or one paused after too many tries), says the PC cannot take this device yet,
  rather than that it was not allowed.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- The app reconnects to a PC through the relay at once when it comes back from the background,
  instead of waiting a second or more for a connection attempt that was frozen in the background,
  and that attempt no longer moves the connection to the other relay. The app's own connection
  then reopens as soon as the relay is back, rather than after its retry wait.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- Reopening the app on a phone connected through the relay no longer shows a red "Relay carrier is
  disconnected" card while it reconnects: the last screen stays as it was, the header says
  Reconnecting… in grey only when reconnecting takes longer than a second, and a translated "Can't
  reach the PC" card appears only after ten seconds of failed reconnecting.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- The PC's server log names a relay session whose device went away (a reload, the app put away, the
  network gone) `carrier_lost`, not `internal_error`: nothing failed on the PC, and `internal_error`
  is left to a session the PC itself could not go on with.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- A PC removed from an account with **I didn't add this** no longer keeps opening for that account's
  devices. Before it lets one in, the PC asks the account service whether its own add still stands,
  and it leaves the account when that add is gone or was replaced. One answer is used for at most
  60 seconds, so a removal refuses new sign-ins within a minute.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- When a PC cannot reach the account service to ask, the device says so and keeps its key, instead
  of reading the refusal as its own removal.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- On this PC's own page, adding it to an account that still shows its earlier add as complete works
  again.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- After an hour in which a PC could not confirm its account, the account's devices are signed out of
  it until it can, also those another device of the account approved. Devices paired with the PC
  itself keep working.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- A PC removed from an account is no longer put back by a device that still has it paired: opening
  it adds nothing to the account, and the PC joins an account again only when it is added at the PC
  itself.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- When a PC leaves an account, a phone that was paired with the PC's own QR code and then joined the
  account with the same key keeps its own access to the PC.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- A device that an account's removal of a PC cut off can join again with the number approved at the
  PC after the PC was restarted, where the PC used to turn it away although its owner pressed
  Approve.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- A phone that is already paired with a PC can put that PC back in its account by scanning the PC's
  QR code. The scan used to end with the phone told it was removed, and without the pairing it had.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- A device of the account that opens a PC which left the account is told to add the PC to the
  account again, and keeps its key. It used to be told that it was removed from the PC.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- Adding this PC with a sign-in that has no two-step sign-in now says so and what works instead; it
  no longer offers **Sign in again**, which could not help, and a second refused press says why.
  ([#4435](https://github.com/devswha/ovis/pull/4435))
- When the phone app reaches a PC directly over its Tailscale address instead of through the relay,
  the header's connection mark now says **Tailscale** ("Directly over Tailscale, not through the
  relay") instead of the Wi-Fi mark and "direct", which read as Wi-Fi on mobile data.
  ([#4507](https://github.com/devswha/ovis/pull/4507))
- Safari's terminal sends ordinary iPhone and iPad keyboard input immediately. Dictation
  revisions and their continuations stay in the editor until commit, then correct only the
  affected text already sent.
  ([#4772](https://github.com/devswha/ovis/pull/4772))
- A failed repair of the read receipts file no longer removes it from its original location.
  ([#4574](https://github.com/devswha/ovis/pull/4574) by @liumoon)
- Read receipts saved while the server stops are written in one go, still mark the terminal read in the Herdr app, and a busy server asks the browser to send them again instead of dropping them.
  ([#4574](https://github.com/devswha/ovis/pull/4574) by @liumoon)
- Signing in on Settings → Devices and PCs → Add a connection to the account this PC is already in
  no longer closes Settings: the sheet closes and Settings shows the account and its PCs. A sign-in
  that the setup checklist's Connect your phone started still goes on to the main screen.
  ([#4510](https://github.com/devswha/ovis/pull/4510))
- Compact sidebar workspace rows now hide the `⋯` menu button while the inline rename field is open
  so it no longer covers the end of the input, drop the `2.5em` minimum width on short branch names,
  and keep the branch tail visible while the row menu is open (#3455).
  ([#4469](https://github.com/devswha/ovis/pull/4469))
- One-line agent rows with the context ring enabled now keep the hover `⋯` button beside the ring
  instead of covering it, and use a `mask-image` fade on the text so forced-colors mode does not
  strip the fade behind `⋯` (#3455).
  ([#4469](https://github.com/devswha/ovis/pull/4469))
- An agent's helper (an ACP child that finished, for one) no longer drops into the folded
  "+N resting" line while the agent that started it still works: the family stays together, above
  the line while any of it is busy.
  ([#4675](https://github.com/devswha/ovis/pull/4675))
- ovis.sh no longer says the app has "no analytics": a new FAQ answer says the Ovis server sends
  anonymous usage counts by default, what they hold and never hold, and how to turn them off, and
  the privacy policy's summary matches it.
  ([#4638](https://github.com/devswha/ovis/pull/4638))
- A slow phone that is the only one viewing a pane on herdr-core no longer loses its terminal
  ("reopen the pane") when an agent prints a large burst of Korean or emoji text: it may now hold
  the pane's output paused for up to 60 s while it catches up, instead of 10 s.
  ([#4662](https://github.com/devswha/ovis/pull/4662))
- Adding a PC over SSH from a PC's window asks to sign in again at once when that window's sign-in
  is too old for an add (more than nine minutes, with no key of its own to prove it), instead of
  saying "Adding it to your account…" while the account service is asked first.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- A PC added to your account over SSH (Add PC with "Add it to my account") now turns its Ovis relay
  on and waits for it to come online, as `ovis add` does, so your phone can open it. The dialog says
  "Added" only once its relay is online; otherwise it says the PC is in your account but its relay
  is not online yet, and to run `ovis status` there. Adding a PC that is already in your account
  again leaves a relay you turned off there off, and says so.
  ([#4542](https://github.com/devswha/ovis/pull/4542))
- When the account service refuses Add PC's account add because your sign-in is too old, the dialog
  now offers Sign in again in place, and the add goes on by itself without typing the host again.
  ([#4542](https://github.com/devswha/ovis/pull/4542))
- A PC that is only listed in your account (an add that stopped at the sign-in) no longer shows as
  "In your account" in Settings → Devices and PCs or in Add a connection's relay tab: Settings says
  "Waiting to be added", and the relay tab keeps Add on its row, which adds the PC already saved here
  instead of saving it a second time.
  ([#4542](https://github.com/devswha/ovis/pull/4542))
- The "Machine offline" messages on a phone now name a relay turned off on the PC as a cause, next to
  the PC being off.
  ([#4542](https://github.com/devswha/ovis/pull/4542))
- Switching tabs no longer flashes a chat and scrolls it from the oldest message to the newest:
  a pane holds the frame it already has and a tab switch appends the presented ones instead of
  reordering the frames already mounted, so React moves none of them and the `scrollTop` of what a
  moved frame scrolled is no longer reset to 0. A split inserts its pane at the new pane's place
  without moving a sibling, and an explicit swap still reorders the two frames so Tab follows the
  left-to-right order, moving no frame of another tab.
  ([#4155](https://github.com/devswha/ovis/pull/4155) by @Shunamxiao)
- When an Ovis server stops partway through turning usage counts off, and another server shares
  its state folder, a browser tab that missed the off can no longer get settings from before
  the off sent with the next install or update event.
  ([#4767](https://github.com/devswha/ovis/pull/4767))
- Back from Chat to the terminal of a herdr-core pane that another device shows at another size,
  the terminal now lands on its newest rows and follows new output, instead of stopping a few
  rows above them and drifting further up with each switch.
  ([#4688](https://github.com/devswha/ovis/pull/4688))
- Dragging a workspace row on a touch screen measures the list once per animation frame; while the
  list scrolled at its top or bottom edge, it was measured twice in each frame.
  ([#4152](https://github.com/devswha/ovis/pull/4152) by @pt-act)
- `ovis tui` no longer stays frozen after a quick `fg`: when its job was stopped from the shell, the
  shell could report it stopped before the screen had stopped, and an `fg` typed at once was lost.
  ([#4752](https://github.com/devswha/ovis/pull/4752))
- A refused jump to a zoom-covered pane no longer changes the terminal screen's last-pane history.
  ([#4725](https://github.com/devswha/ovis/pull/4725))
- `ovis tui` finds the core named in herdr's plugin settings, honors the desktop app's custom
  session, and keeps relative socket paths tied to the folder where the command was run.
  ([#4725](https://github.com/devswha/ovis/pull/4725))
- A core started by `ovis tui` over SSH no longer passes the forwarded X display to later panes.
  ([#4725](https://github.com/devswha/ovis/pull/4725))
- The desktop `ovis` command no longer uses a remembered port after its app's server stops.
  ([#4725](https://github.com/devswha/ovis/pull/4725))
- `ovis tui` stops with its job again on a busy machine: when the shell stopped the job, the screen
  could read its launcher as still running in the moment before it stopped, and then stayed running
  in the stopped job instead of stopping with it.
  ([#4776](https://github.com/devswha/ovis/pull/4776))
- The X on an unconfirmed message dismisses only its saved display copy, including while offline.
  Exact dismissed IDs stay hidden after reconnecting or reloading; no pending input is cancelled
  or resent, and uncertain delivery is not treated as confirmation. When this connection still holds
  the message, the PC also drops its unconfirmed record, so the pane takes queued messages again,
  and dismissing a copy in another tab never hides the message from the tab that still holds it.
  ([#4176](https://github.com/devswha/ovis/pull/4176) by @odfalik)
  ([#4477](https://github.com/devswha/ovis/pull/4477))
- A device the account just let in, opening a PC (in an account with no signed list) that has not
  read it yet, is told the PC is checking the account and asks again, instead of being refused
  until the PC's next read. Once a read finished without the device, it is refused as before.
  ([#4735](https://github.com/devswha/ovis/pull/4735))
- Delete worktree checkout… on a herdr-core PC deletes only the checkout its confirmation named: when
  the workspace has moved to another checkout since, or one was added again at that folder, the delete
  is refused and nothing is removed.
  ([#4766](https://github.com/devswha/ovis/pull/4766))

### Maintenance
- Tests: the in-memory account service answers the signed list's routes (the genesis, the log, wraps,
  placing entries at the head, claims and posts) on the accounts, sign-ins and PCs it already holds,
  and lies on request (an injected entry, a withheld tail, a fork, a wrong head, a flipped byte) so
  that tests can show a member is not fooled.
  ([#4582](https://github.com/devswha/ovis/pull/4582))
- Tests: the in-memory account service does what a signed list adds there: it links a device's
  member key to its sign-in, lets a device another member allowed into an older PC's snapshot at
  once, signs out a device that is put out, makes a list's invite the service's own, takes wraps
  with no entry, and refuses a one-press admission for an account that keeps a list. It also takes
  the one-request move of an account onto its list, and can fake such a move, withhold an answer
  or list a removed key again.
  ([#4608](https://github.com/devswha/ovis/pull/4608))
- Tests: the in-memory account service takes a PC's post of its keys with the plain invite it
  joined by and that line's proof, refuses one the list does not hold or that does not verify, and
  shows both to the account's devices. A PC completes its listing on its own mailbox pull, as the
  service allows, so a PC of an account that keeps a list can finish its add.
  ([#4646](https://github.com/devswha/ovis/pull/4646))
- The server can run an agent over ACP under a keeper program (`ovis-acp-keeper`) in a herdr-core
  terminal, show its permission requests as approval cards, and pick the session up again after a
  restart. Nothing starts such an agent yet; the keeper ships beside the Rust PTY host.
  ([#4573](https://github.com/devswha/ovis/pull/4573))
- `bun run build:web` puts the shell into the Android build (`OVIS_APP_SHELL_DIR` names the
  dist-shell to carry, else it is built from the checkout). `OVIS_APP_SHELL=hosted`, the default
  with `OVIS_APP_URL`, loads it from the network as before, for a preview app; Gradle refuses to
  package that as the store app or as an app bundle.
  ([#4558](https://github.com/devswha/ovis/pull/4558))
- The oldest client a PC supports is one constant, `MIN_SUPPORTED_CLIENT_VERSION`, and a test keeps it
  at or below a client both app stores have carried for 14 days (`server/relay/store-app-versions.json`).
  `scripts/relay-client-skew-regression.ts`, in the browser lane, runs an older release's client against this server.
  ([#4557](https://github.com/devswha/ovis/pull/4557))
- `OVIS_APP_HOME=bundled` at `bun run build:web` builds a phone app whose first screen is its own
  Connect a PC page, as before.
  ([#4490](https://github.com/devswha/ovis/pull/4490))
- Panes no longer each ask the server for this device's role when they open; they use the role the
  app already knows.
  ([#4472](https://github.com/devswha/ovis/pull/4472))
- CI: what a pull request changed is read from the run's own merge commit, not from the base branch as
  the pull request last saw it, so the files of pull requests merged in between no longer keep its
  docs-only and browser-job skips from applying.
  ([#4447](https://github.com/devswha/ovis/pull/4447))
- CI: a pull request that changes the desktop app runs the app's unit tests, its type check and its
  build on Linux x64 and Windows x64 instead of all five builds. The five builds run every day on
  main, at a release, and for a pull request that changes the build workflow itself.
  ([#4449](https://github.com/devswha/ovis/pull/4449))
- A pull request that changes only server or shared code builds and smoke-tests the remote bundle on
  Linux x64 and Windows; the Linux arm64 and macOS bundles are built for a pull request that changes
  the bundle or PTY host builds, the lockfile, the integrations' installers or the server's PTY and
  macOS code, and always for a `remote-v*` tag.
  ([#4433](https://github.com/devswha/ovis/pull/4433))
- The SSH job of the remote bundles fails on a GitHub-hosted runner without `sudo` or Docker instead
  of passing with the password checks skipped.
  ([#4433](https://github.com/devswha/ovis/pull/4433))
- CI's Fast checks and Integration tests can prefer the fastest self-hosted machine's own label
  (`CI_FAST_SELF_HOSTED_LABELS`, `CI_INTEGRATION_SELF_HOSTED_LABELS`) and fall back to the shared
  pool while its queue is long or it looks offline. herdr-core live contract runs GitHub-hosted
  unless `CI_HC_LIVE_LABELS` moves it back.
  ([#4745](https://github.com/devswha/ovis/pull/4745))
- A pull request's Remote PC bundles run takes two GitHub-hosted runners instead of four: its
  Linux job also assembles the Windows bundle and runs the SSH checks on the bundle it built, and
  a change to the server's unit tests or notes alone no longer starts it. A tag or a manual run
  keeps every job as before.
  ([#4748](https://github.com/devswha/ovis/pull/4748))
- CI's runner route reads the Actions API's queued and running jobs once for the Linux, Rust PTY
  host and Native Windows install routes, instead of a second full read for winvm's jobs.
  ([#4742](https://github.com/devswha/ovis/pull/4742))
- A pull request that changes only the server (its fixtures aside, beside paths that cannot reach
  the browser jobs) runs Browser regression without the demo scripts that load no file of the
  server: they check the static demo build, which no server change reaches. Every other pull
  request, and every push, manual run and release validation, runs them all as before.
  ([#4744](https://github.com/devswha/ovis/pull/4744))
- A pull request whose changes cannot reach the browser jobs (unit tests, the terminal client, the
  phone and native apps' own folders, the push worker, the site, the installers, the runner
  launcher, another workflow, changelog fragments) skips the Browser regression jobs; "Integration
  and browser" then passes on the integration tests. Any other path, and every push to `main`, runs
  them as before.
  ([#4441](https://github.com/devswha/ovis/pull/4441))
- A pull request that changes only the client (`src/` but the account and relay code the `ovis`
  command shares, `public/`, `index.html`, changelog fragments) skips the herdr-core live contract,
  Rust PTY host and Native macOS session identity jobs, none of whose tests loads those files. Any
  other path, and every push to `main`, Release and manual run, runs them as before.
  ([#4747](https://github.com/devswha/ovis/pull/4747))
- CI: a draft pull request's Native Windows install, which fails at its first step without running a
  test, no longer takes the maintainer's Windows VM for a whole round: it stays on GitHub's runner.
  ([#4443](https://github.com/devswha/ovis/pull/4443))
- The loopback Pages server the browser scripts serve the hosted shell with now follows Pages' own
  html handling (its `.html` redirects, and the rules it ignores), and
  `scripts/pages-dev-check.ts` checks the built shell under `wrangler pages dev`.
  ([#4564](https://github.com/devswha/ovis/pull/4564))
- `bun run build:web` puts the shell into the iOS build too (the same `app/bundled-shell` the
  Android build takes). `OVIS_APP_SHELL=hosted`, the default with `OVIS_APP_URL`, loads it from the
  network as before, for a preview app; the Xcode build refuses to archive that as `sh.ovis.app`.
  ([#4563](https://github.com/devswha/ovis/pull/4563))
- Five checks that failed on a loaded CI runner now wait for what they check: the account card
  tests wait for the press's work to finish, two demo browser checks hold the demo's opening turn,
  and the prompt card check times the quick re-read at the server instead of the whole page.
  ([#4698](https://github.com/devswha/ovis/pull/4698))
- Keep the demo's finish notification from intercepting the workspace reorder regression's
  long presses.
  ([#4724](https://github.com/devswha/ovis/pull/4724))
- The terminal screen's job-control test now cleans up its launcher and screen, even on failure.
  ([#4725](https://github.com/devswha/ovis/pull/4725))

## [0.5.9] - 2026-11-21

### Added
- The desktop app has a built-in browser, off until Built-in browser is turned on in Settings: its
  tabs are listed under Browser in the sidebar and open beside the pane, in a profile signed in to
  nothing else, and an agent's tabs keep cookies of their own and take input only once you take
  control. Blocked sites (and their subdomains) are never loaded, and no tab can reach an Ovis server.
  Beside the conversation, a panel lists the files the browser kept and a card with a live picture of
  each tab an agent uses (refreshed every few seconds, more slowly with many agent tabs; on Linux under
  X11, elsewhere only for the tab you have open).
  ([#4405](https://github.com/devswha/ovis/pull/4405))

### Changed
- Ovis account Step 2 safety controls are on by default. To opt out on one PC, see
  [Turning Step 2 off](docs/account.md#turning-step-2-off) for the herdr plugin’s `.env` and
  plugin-only restart, or the desktop app’s launch environment.
  ([#4377](https://github.com/devswha/ovis/pull/4377))
- Settings → Devices and PCs → Add a connection → Ovis relay shows buttons instead of paragraphs:
  signed out, the sign-in buttons; signed in, one **Add this PC to my account** that also turns the
  relay on and then says **Added**; with this PC in your account, your account's PCs with one button
  each. The phone's QR code is a small **Phone QR code** link under them.
  ([#4416](https://github.com/devswha/ovis/pull/4416))
- Add this PC's wait offers **Sign in again** once when the account wanted a fresh two-step sign-in:
  signing in again on this PC adds it in one press.
  ([#4416](https://github.com/devswha/ovis/pull/4416))
- Settings → Devices and PCs shows the account as one line, **Signed in with GitHub** with **Manage
  account** and **Sign out**; the ways to sign in, the plan and **Delete account** are in **Manage
  account**. Signed out, the page shows no account card where Add a connection signs in, this PC
  shows no ID line, and the page has no sentence under its title.
  ([#4416](https://github.com/devswha/ovis/pull/4416))
- Settings → Devices and PCs shows strict mode as one row of More settings, **Strict mode (Linux)**
  with its switch; what it ends is named when you turn it on. The account's PCs there carry no line
  or link to app.ovis.sh.
  ([#4416](https://github.com/devswha/ovis/pull/4416))

### Fixed
- **Add this PC to my account** pressed again on a PC already in your account keeps it in the
  account and ends with **Added**, instead of taking it out and listing it again.
  ([#4412](https://github.com/devswha/ovis/pull/4412))
- A PC opened from app.ovis.sh shows who is signed in to the hosted app, with Sign out, at the top of
  Settings → Devices and PCs, and More holds Sign out on a phone: since the app opens a PC instead
  of the overview, the overview's Sign out was out of sight.
  ([#4416](https://github.com/devswha/ovis/pull/4416))
- app.ovis.sh no longer stops at "Something went wrong" (Unable to preload CSS) on every start after
  a phone asked for one of its files during a deployment: a file the site lacks is now a 404 the
  browser asks for again, not the page kept as that file for a year. When the app's code still
  fails to load, the page reloads once by itself, then offers Try again instead of the crash screen.
  ([#4413](https://github.com/devswha/ovis/pull/4413))

## [0.5.8] - 2026-11-21

### Added
- Settings → Agents has a Browser tool row for Claude Code, Codex and GitHub Copilot: pick Chrome
  DevTools MCP or Playwright MCP and Ovis adds that MCP server, at a pinned version and with a
  throwaway browser profile, when it starts the agent. None is the default.
  ([#4342](https://github.com/devswha/ovis/pull/4342))
- The Android app adds a PC you already reach over SSH: **SSH** under **Add a PC**, with no relay,
  no account and no port open but SSH. The phone signs in with a key of its own (registered there
  with your password once, or by copying or sharing its line into `authorized_keys`), or, under
  **Advanced**, with a private key you paste in (OpenSSH or PEM; ed25519, RSA or ECDSA; with a passphrase or
  not). The PC's host key fingerprint is shown to confirm first, and a changed one stops the app
  until you forget it on purpose. Keys stay on the phone, sealed by the Android Keystore.
  ([#3862](https://github.com/devswha/ovis/pull/3862))
- Where that account has no Ovis yet, the phone can install it there with the official installer,
  without sudo, and then opens it.
  ([#3862](https://github.com/devswha/ovis/pull/3862))
- An SSH PC in **Your PCs** has **Manage**: rename it, show the phone's key again, set it up
  again, forget its host key, or remove it, optionally taking the phone's key out of the PC's
  `authorized_keys` too. When it cannot open, the error page says why (the host key changed, the
  key was refused, the PC is out of reach, Ovis is not installed or not running there) and gives
  the one command to run on the PC.
  ([#3862](https://github.com/devswha/ovis/pull/3862))
- Desktop and Mac apps: Settings → Chat → Files → Browser for links opens the web links you click in
  Ovis in a browser you pick from the ones on this computer (agent-browser too, when it is
  installed). Sign-in pages still open in the system's default browser, which stays the default.
  ([#4344](https://github.com/devswha/ovis/pull/4344))
- With the step-2 account switch on, Add this PC to my account adds the PC in one press when you
  signed in just now with two-step sign-in set: no other device has to type digits. Your other
  devices get a notice with a one-tap remove, and the new PC is marked new for 24 hours.
  ([#4347](https://github.com/devswha/ovis/pull/4347))

### Changed
- Settings > Devices and PCs > Account is compact: one row names the sign-in, the plan and its PCs
  with a small Sign out, and the ways to sign in are one row of icon chips. Delete account is a small
  text button at the bottom of the page that still asks first.
  ([#4352](https://github.com/devswha/ovis/pull/4352))
- Adding a PC over SSH or Tailscale connects straight to the Ovis running there when exactly one
  of the account's Ovis servers answers and no session was named, with no list to choose from.
  Advanced settings can use the PC's default herdr session instead. Current PCs never list this
  app's test sessions or sessions started from temporary or cache folders; an older PC can still
  report a few of them.
  ([#4350](https://github.com/devswha/ovis/pull/4350))
- A PC that only an account introduction put on this device is no longer opened by itself when the
  app starts: open it once yourself, and the app reopens it as before from then on.
  ([#4363](https://github.com/devswha/ovis/pull/4363))
- app.ovis.sh and the phone apps never land on the overview of your PCs any more: they open the PC you
  used last (or, when it is switched off, the next saved one that is not). Signed in, when this device has
  no PC of its own or each is off, they open the account's PC seen most recently that this device is not in
  yet, with its join card on its own page (nothing opens before you press it).
  When every PC is off, signed in you get Add a PC, listing your PCs and the account's; signed out, the
  sign-in, with Add a PC behind Start without signing in. A PC just added to the account that no device is
  in yet opens on its own page asking for the number its screen shows. The overview opens only on purpose,
  from Settings → Devices and PCs → Relayed connections or its own address.
  ([#4348](https://github.com/devswha/ovis/pull/4348))
- Add a connection → Phones and devices opens on the Ovis relay, the same panel as the relay tab: sign in,
  then one press shows the QR code for the phone's Ovis app (a PC already in an account shows none: sign in
  to that account on the new device instead). The other choice, "Without signing in (same Wi-Fi ·
  Tailscale)", shows only when this PC can offer one: its Tailscale address, Portal, the pairing code (on
  its own where no address is known), or the one Tailscale step that would give a phone an address
  (install, sign in, or serve Ovis on the tailnet), instead of "No address a phone can open".
  ([#4353](https://github.com/devswha/ovis/pull/4353))
- Adding a sign-in method that already belongs to another Ovis account now says to take it off that
  account first, with a **See how** link to the steps in the guide, instead of only that nothing
  changed.
  ([#4384](https://github.com/devswha/ovis/pull/4384))

### Fixed
- Signing in on the PC's own Ovis page, in a browser on that PC, goes straight to Google, Apple or
  GitHub and back, with no code to type; other browsers still sign in with a code, and the code
  page names only the providers it offers.
  ([#4351](https://github.com/devswha/ovis/pull/4351))
- After signing in from the relay tab of Add a connection, Add this PC to my account is right there.
  ([#4351](https://github.com/devswha/ovis/pull/4351))
- A PC waiting to be added says how to finish with no second device (app.ovis.sh in another tab),
  and no longer says it is in the account before the device that added it has finished.
  ([#4351](https://github.com/devswha/ovis/pull/4351))
- A new device of the account can be let into the PC from the PC's own Ovis window, by typing the
  number the new device shows (Settings → Devices and PCs).
  ([#4351](https://github.com/devswha/ovis/pull/4351))
- The sign-in screen at app.ovis.sh and in the phone and desktop apps offers every way the account
  service signs in (Google and Apple too), not GitHub alone.
  ([#4335](https://github.com/devswha/ovis/pull/4335))
- After a PC's Ovis restarts while you are moving a workspace, the sidebar now checks the restarted
  server's order even when it arrived before the move was confirmed, instead of waiting for the next
  update.
  ([#4315](https://github.com/devswha/ovis/pull/4315))
- On a phone, Back from New workspace no longer opens it again when Back had just closed its agent
  list or folder browser: its fields could be written into the address of the page under it.
  ([#4387](https://github.com/devswha/ovis/pull/4387))

## [0.5.7] - 2026-11-21

### Maintenance
- Groundwork for keeping an Ovis account's devices safe on every PC in it: a signed, append-only
  safety log on each PC with one admission order, account removals kept apart from a PC's own
  Revokes, blocks and freezes that each PC applies and lifts, `ovis recover` and a lock confirmed on
  the PC's screen, a relay pairing that proves its key and waits for the PC's screen to approve it,
  and the account screens in the app, Not me included. These safety controls are behind
  `OVIS_ACCOUNT_OPENS_ALL`, which is off by default. One part runs with it off: after signing in to
  the account, the app asks the account service to register this device's key before it reads the
  PC list, and goes on as before when the service has no such route. Remote PCs reached over SSH
  take the new bridge (bundle 51) once, by themselves where automatic bridge updates are on, else
  through Update bridge.
  ([#4278](https://github.com/devswha/ovis/pull/4278),
  [#4286](https://github.com/devswha/ovis/pull/4286),
  [#4290](https://github.com/devswha/ovis/pull/4290),
  [#4293](https://github.com/devswha/ovis/pull/4293),
  [#4297](https://github.com/devswha/ovis/pull/4297),
  [#4300](https://github.com/devswha/ovis/pull/4300),
  [#4303](https://github.com/devswha/ovis/pull/4303),
  [#4307](https://github.com/devswha/ovis/pull/4307),
  [#4308](https://github.com/devswha/ovis/pull/4308),
  [#4309](https://github.com/devswha/ovis/pull/4309),
  [#4310](https://github.com/devswha/ovis/pull/4310),
  [#4318](https://github.com/devswha/ovis/pull/4318),
  [#4319](https://github.com/devswha/ovis/pull/4319),
  [#4301](https://github.com/devswha/ovis/pull/4301),
  [#4312](https://github.com/devswha/ovis/pull/4312),
  [#4283](https://github.com/devswha/ovis/pull/4283),
  [#4322](https://github.com/devswha/ovis/pull/4322),
  [#4324](https://github.com/devswha/ovis/pull/4324),
  [#4311](https://github.com/devswha/ovis/pull/4311),
  [#4327](https://github.com/devswha/ovis/pull/4327))
- Browser regressions: the three races behind relay-offline-reasons-regression's occasional
  failures are fixed in the script, without sleeps
  ([#4313](https://github.com/devswha/ovis/pull/4313)), and workspace-touch-reorder-demo-regression
  counts a pass on its second run until the reorder race in
  [#4316](https://github.com/devswha/ovis/issues/4316) is fixed
  ([#4317](https://github.com/devswha/ovis/pull/4317)).

## [0.5.6] - 2026-11-20

### Added
- Add a connection → Direct opens another PC's Ovis in this window by its https address: type the
  six-digit pairing code that PC shows, and this PC pairs with it as one of its devices.
  ([#4272](https://github.com/devswha/ovis/pull/4272))
- The server can add another PC's Ovis by its https address and the six-digit code that PC shows
  (`POST /api/machines/address`): it pairs as one more device that PC can revoke, keeps the token in
  a private file, and shows that PC's workspaces and terminals here as a relay PC's are.
  ([#4264](https://github.com/devswha/ovis/pull/4264))
- On herdr-core, an agent waits for you while Ovis reads its question, permission or confirmation
  on its screen, even where the agent reports working (a Codex question) or nothing yet (Claude
  Code's folder trust): the sidebar, Agents, the inbox's Needs you and the waiting alert follow
  the card, once per card, and the agent's own status is back once it is answered or gone. Ovis
  reads a terminal a page shows every second and every other working agent's terminal every third
  second. A chat message sent to such an agent waits as one for a working agent does: with
  automatic sending off it is held for Send now.
  ([#4227](https://github.com/devswha/ovis/pull/4227))
- Signed in to the Ovis account on a PC that is in it, the account's other PCs that are not in the app
  yet show in the sidebar by themselves: Add where one would pair (approved on another device, as
  before), Switched off with Check again where one does not answer.
  ([#4274](https://github.com/devswha/ovis/pull/4274))
- A link to the hosted app ending in `#sign-in=github` or `#sign-in=google` opens it straight on
  that provider's sign-in, once: a provider the account service does not name does nothing (an
  answer naming none included; only when the service does not answer at all does the app's own
  list count), a page already signed in does nothing, and a reload or Back does not start it again.
  ([#4253](https://github.com/devswha/ovis/pull/4253))
- On a phone, More holds Add a PC. For a hosted PC page, in the hosted app or inside the phone app,
  it opens Add a PC (`/#add`). A PC the phone app opened by its address goes back to the app's own
  screens.
  ([#4276](https://github.com/devswha/ovis/pull/4276))
- In the hosted app, the sidebar lists the other PCs this device is paired with under the PC it
  shows: a tap opens one, and a PC that does not answer reads Off with Check again.
  ([#4279](https://github.com/devswha/ovis/pull/4279))

### Changed
- The iPhone and Android apps open on the Ovis account's sign-in (GitHub, Google and Apple, as the
  account service offers them); Start without signing in leads to Add a PC: scan a QR code, enter
  an address on Tailscale or Wi-Fi, or (where the app can) SSH. Try the demo is no longer on the first screen.
  ([#4256](https://github.com/devswha/ovis/pull/4256))
- A device that asks to join your account now shows a plain card on the device you already use:
  "Add a new device?" and "Check the number, then approve". You still pick the number the new
  device shows.
  ([#4259](https://github.com/devswha/ovis/pull/4259))
- Joining a PC in your account from a new device now leads with approval on a device you already
  use, in one short line. The Add-a-PC sheet shows its progress as thin bars alone, without a
  "Step n of 4" line.
  ([#4259](https://github.com/devswha/ovis/pull/4259))
- Settings → Devices and PCs → Add a connection has three tabs: Ovis relay, Tailscale (the PCs of
  your Tailscale login, each connected over SSH) and Direct (one field for an SSH alias, `user@host`
  or a tailnet name, with your ssh config hosts one press away). Phones and devices sits beside them.
  ([#4258](https://github.com/devswha/ovis/pull/4258))
- The hosted app's sign-in reads "Your PCs, anywhere. Sign in to your Ovis account", says a first
  sign-in makes the account, and offers Start without signing in instead of Pair with a QR or code.
  Start without signing in leads to Add a PC: scan a QR code (in the phone app), enter an address
  on Tailscale or Wi-Fi, SSH where the phone app can, and the PCs this device paired.
  ([#4266](https://github.com/devswha/ovis/pull/4266))
- The hosted app opens straight into the PC this device opened last when it starts, instead of a
  list of PCs; Back from that PC stays on the front page.
  ([#4266](https://github.com/devswha/ovis/pull/4266))
- A phone that is not signed in and scans a PC's QR code that asks for an Ovis account now signs in
  from the pairing screen with the account's own sign-in buttons, then comes back to the same pairing
  without a new scan; the pairing still waits for Add and pair. Where the page has no account
  service, it still says to sign in on this device and scan again.
  ([#4246](https://github.com/devswha/ovis/pull/4246))
- The hosted app's pairing steps (confirm, compare, waiting for the PC's approval, connecting,
  ready, refused) sit on one plain page with Back, a thin progress bar and the PC as a card, and
  wear the Ovis sheep, which moves gently (still under reduced motion).
  ([#4242](https://github.com/devswha/ovis/pull/4242))
- A PC added here that keeps failing to connect says why in the sidebar instead of "Reconnecting…" and a
  pointer to Manage PC: "Switched off" when the relay has nobody for it, "Could not reach this machine"
  when SSH cannot connect to it, the relay does not answer or the PC does not finish connecting. A
  Check again button has it try again at once; a device that only watches sees the reason without it.
  ([#4265](https://github.com/devswha/ovis/pull/4265))
- The daily anonymous usage counts now say when the app was opened from a device paired through
  the Ovis relay (through the relay or directly) or through Portal (`relay`, `portal`), which were
  counted as `unknown` and `proxy` before. Only those words are sent, never an address, a Portal
  name or a relay ID.
  ([#4260](https://github.com/devswha/ovis/pull/4260))

### Fixed
- `ovis add` on an account that already lists as many PCs as it can says to remove one in the Ovis
  app and run `ovis add` again, instead of showing the account service's bare 409 code.
  ([#4216](https://github.com/devswha/ovis/pull/4216))
- `pair` and `pair --approve` no longer wait forever when Ovis answers its health check and then
  stops answering: they give up after the time limit their later requests already had, and say so.
  ([#4207](https://github.com/devswha/ovis/pull/4207))
- `ovis add` prints why there is no code to type without the server route in front of it, and
  names GitHub or Google on its sign-in line only at the real account service.
  ([#4207](https://github.com/devswha/ovis/pull/4207))
- An alert still waiting to go out is called off when its pane closes, or when its tab, workspace
  or worktree closes, instead of reaching the phone after the pane is gone.
  ([#4224](https://github.com/devswha/ovis/pull/4224))
- Signing in to the account from the Android app no longer keeps loading forever after the
  browser returns: the app now reads the sign-in result the account service sends back.
  ([#4215](https://github.com/devswha/ovis/pull/4215))
- Chat keeps following new messages when the transcript shifts as its rows are measured.
  ([#4197](https://github.com/devswha/ovis/pull/4197))
- On Unix, when the last viewer explicitly detaches from a herdr terminal, the attach now has up
  to 2 seconds to deliver keys and wheel scrolls it already accepted. Windows attaches still
  close immediately, as do attaches with a pending lone Ctrl+B or whose viewer's connection is
  closed or revoked.
  ([#4182](https://github.com/devswha/ovis/pull/4182))
- Adding a PC to your account no longer fails for good when the connection to the account service
  drops under one of its requests: the request goes again once the browser is back online, or after
  2 and then 8 seconds, at most three times in all, and waits as long as a busy account service
  asks.
  ([#4226](https://github.com/devswha/ovis/pull/4226))
- A pi pane that herdr lists as `gentle-shell` opens in Chat like any pi pane once the web UI's
  pi extension is installed in gentle-shell's own home, instead of saying Ovis cannot read it.
  ([#4225](https://github.com/devswha/ovis/pull/4225))
- On herdr-core, an arrow pressed right after Enter (Up for the shell's history, say) no longer
  holds up the terminal for 2 to 3 seconds. While the program's output was still on its way to the
  screen, the arrow waited for a pause in typing, and every key typed after it waited too.
  ([#4180](https://github.com/devswha/ovis/pull/4180))
- On herdr-core, answering a picker you opened (such as `/model`) while another card waits no
  longer ends that card's wait early and alerts it a second time.
  ([#4237](https://github.com/devswha/ovis/pull/4237))
- On a herdr-core server, a repository's workspace whose shell went into one of its worktrees stays
  the repository's row after Ovis restarts or updates. It was drawn as that worktree, and Delete
  worktree checkout… on it deleted the other workspace's checkout. A workspace Ovis did not open
  now nests by the folder its first terminal started in: one started outside the repository
  stays outside it after a `cd` into it.
  ([#4203](https://github.com/devswha/ovis/pull/4203))
- On a herdr-core server, Delete worktree checkout… is refused while another workspace is open on
  that checkout or has a terminal in it, instead of leaving that workspace in a deleted folder.
  It is also refused for a checkout removed and added again at the same path since the row was
  drawn, however long ago that was.
  ([#4203](https://github.com/devswha/ovis/pull/4203))
- On a herdr-core server, a workspace in a folder where git answers slowly (a network folder, a very
  large repository) no longer slows every sidebar refresh by 2 seconds, and nests under its
  repository as soon as git answers.
  ([#4203](https://github.com/devswha/ovis/pull/4203))
- The trial join (fleet preview) finds herdr when HOME is reached through a link, and its consent
  promises to turn lingering on only where it then does.
  ([#4218](https://github.com/devswha/ovis/pull/4218))
- Running the trial join again keeps the earlier trial server running when that run is interrupted
  before it changes anything, or when the `--port` it asks for is already taken when the run starts.
  ([#4218](https://github.com/devswha/ovis/pull/4218))
- An interrupted trial join no longer leaves a half-made folder or unit file behind, a second Ctrl+C no
  longer cuts its rollback short, and after the add it says that the account's list may still name the
  machine.
  ([#4218](https://github.com/devswha/ovis/pull/4218))
- Where the trial join cannot see its server stopped under systemd, it names the command that also
  disables the service.
  ([#4218](https://github.com/devswha/ovis/pull/4218))
- The header's note from an earlier link or notification tap ("That agent has closed", "That link's
  workspace is closed") goes when you pick another pane (a click, a key, a split slot), instead of
  staying beside it for eight seconds.
  ([#4209](https://github.com/devswha/ovis/pull/4209))
- A PC that this device finds off no longer reads Ready with Open for up to fifteen minutes. Its row,
  its details and Needs you say "Machine offline", when it was last seen and why, and offer Details.
  ([#4230](https://github.com/devswha/ovis/pull/4230))
- When this device cannot reach the relay, a PC reads "Could not reach this machine" and says to
  check this device's network; its row offers Check again instead of Open. The screen after Open
  uses the same two headings.
  ([#4230](https://github.com/devswha/ovis/pull/4230))
- The list of PCs checks its PCs again every minute while it is open. A check the relay turned away
  no longer reads "No answer": the row keeps what it said, and that PC is checked first next time.
  ([#4230](https://github.com/devswha/ovis/pull/4230))
- In the PCs table, a long state wraps to a second line instead of being cut off.
  ([#4230](https://github.com/devswha/ovis/pull/4230))
- When the account service cannot be reached, the PCs it listed no longer turn "Machine offline" fifteen
  minutes later by this device's clock: they keep what the account last said.
  ([#4230](https://github.com/devswha/ovis/pull/4230))
- When the relay turns this device away before it is connected (it is busy), a PC reads "Could not reach this
  machine" and says the relay turned this device away, instead of blaming this device's network. Open says the same.
  ([#4230](https://github.com/devswha/ovis/pull/4230))
- A Markdown file's Preview draws reference-style links (`[text][label]` with `[label]: address`)
  as links, and leaves their definition lines out, as GitHub does. The Preview now reads Markdown
  the CommonMark way, so lists, headings and emphasis that span lines also read as on GitHub;
  chat messages are unchanged.
  ([#4177](https://github.com/devswha/ovis/pull/4177))
- A pane opened while Ovis runs now sends its first question or finish alert when the agent reaches
  it before Ovis first reads the new pane, about half a second after it opens.
  ([#4240](https://github.com/devswha/ovis/pull/4240))
- Keys typed into a terminal while the browser reports the device offline, and keys still waiting
  to go when the network went (the first keys for a new terminal, or for a pane coming back from
  idle) stay on screen as held input until you send or discard them. They are never sent by
  themselves when the network comes back, on the same connection or a new one, and no key queued
  behind them, Enter included, goes ahead of them. A server on the same device, reached directly
  rather than through the relay, still takes typing while offline.
  ([#4245](https://github.com/devswha/ovis/pull/4245))
- A chat message sent while a new workspace's agent is still starting is no longer queued after its
  page left the pane and came back while it waited, nor once it waited past the 45-second send
  deadline, and a message the queue already sent or discarded is not queued or typed again when its
  request arrives a second time.
  ([#4157](https://github.com/devswha/ovis/pull/4157))
- A queued message whose paste would reach the terminal after the send deadline now types nothing
  and says it was not sent.
  ([#4157](https://github.com/devswha/ovis/pull/4157))
- Closing a phone sheet no longer restores the old pane's URL while a new pane is opening,
  including after creating a worktree.
  ([#4194](https://github.com/devswha/ovis/pull/4194))
- `ovis status`, `add` and `pair --approve` against a machine profile now say when the plugin's
  settings file sets `OVIS_STATE_DIR` over the one the command was run with, name that file, and
  say how to reach the profile, instead of only that Ovis is not running.
  ([#4238](https://github.com/devswha/ovis/pull/4238))
- In the Android app, a PC's QR code scanned while the app shows your account's PCs now opens that
  PC, instead of leaving the list of PCs on screen. A PC's link written with the default port
  (`https://app.ovis.sh:443/...`) keeps its pairing offer when the app opens it.
  ([#4231](https://github.com/devswha/ovis/pull/4231))
- A PC's own page, on a signed-in device that the PC still has to approve, now offers to join that
  PC right there, instead of falling back to the list of PCs. After Ask to join it shows this
  device's number and says to press Approve on the PC's Ovis screen when it shows the same number
  (or run `ovis pair --approve`), then opens the PC once it is approved. A refusal or a request that
  ran out is said on the same screen.
  ([#4231](https://github.com/devswha/ovis/pull/4231))
- The chat queue no longer types a queued message into the turn of the one before it when Send now is
  pressed as a turn ends, when Send now is pressed twice during a Codex restart, when a status check
  reads an older snapshot, or when a message is sent to the queue right after the queue typed one.
  ([#4214](https://github.com/devswha/ovis/pull/4214))
- On a phone, the hosted app's PC details no longer open again when Add a PC is opened and closed
  between closing a sheet opened from them and closing the details; Back still opens them.
  ([#4243](https://github.com/devswha/ovis/pull/4243))
- On a phone, the hosted app's PC details no longer open again when closed right after a sheet
  opened from them was closed; Back still opens them.
  ([#4220](https://github.com/devswha/ovis/pull/4220))
- Revoking a paired device on this PC ends every entry of that device's key, and their sessions,
  in the same step.
  ([#4255](https://github.com/devswha/ovis/pull/4255))
- A device the account removes leaves the account on this PC even when it was paired again here
  after the removal was signed; that newer pairing on this PC stays.
  ([#4255](https://github.com/devswha/ovis/pull/4255))
- The setup guide's Done step says "This address can't get alerts." on a plain-http address, as the
  alerts step does, instead of "Alerts off".
  ([#4208](https://github.com/devswha/ovis/pull/4208))
- A Send test that never got the PC's answer (the network, a restart) no longer marks this device's
  alerts off; only the PC answering that it could not push does.
  ([#4208](https://github.com/devswha/ovis/pull/4208))
- The setup guide's phone step keeps its other ways waiting while the relay starts, also after Back
  or Continue and back again, and a relay start that never answers gives up after 20 seconds
  instead of holding them for good.
  ([#4206](https://github.com/devswha/ovis/pull/4206))
- Plan usage turned off on another device while this browser was closed is no longer read again
  by a setup guide reopened here.
  ([#4206](https://github.com/devswha/ovis/pull/4206))
- Turning usage counts off takes precedence when two Ovis servers share a state folder. If
  another server takes over the lock before a telemetry change can be saved, the app reports
  the failure so you can try again.
  ([#4204](https://github.com/devswha/ovis/pull/4204))
- Two held messages with the same words both come back in Recover unsent text after the app
  replaces the page, instead of one.
  ([#4187](https://github.com/devswha/ovis/pull/4187))
- A typed answer to a question card from Claude, OmO, omp, Hermes or OpenCode v1 sends its Enter only
  when the field still holds exactly that answer under the same question: words typed there
  meanwhile, or a question answered in the terminal, now stop it instead of being submitted.
  ([#4187](https://github.com/devswha/ovis/pull/4187))

## [0.5.5] - 2026-11-19

### Added
- Ovis for the desktop opens `ovis://open?ws=…&pane=…&view=terminal|chat` links: another program
  on the PC shows that pane in the app's window, without reloading it, instead of in a browser tab.
  ([#3868](https://github.com/devswha/ovis/pull/3868) by @fivetaku)
- New workspace and New tab offer an effort level for DeepSeek Harness (off, low, high, max), saved
  where dsh-tui's own `/effort` keeps it, since dsh-tui has no flag for it: it becomes dsh-tui's
  default for later sessions too, even if the session does not start, and a default set in dsh-tui's
  /settings wins over it. Two dsh-tui launches started at about the same time may both start on the
  later level. New worktree offers no level: its dsh-tui starts on dsh-tui's own default.
  ([#3816](https://github.com/devswha/ovis/pull/3816) by @jimbb)
- With Agents under workspaces on, a workspace row with agents under it folds and unfolds them on a
  click, Enter or Space (Left and Right too), and its menu offers Collapse and Expand. A folded row
  keeps the selected agent's place, the waiting state and a count of what is hidden; the fold is
  kept per PC on this device.
  ([#3845](https://github.com/devswha/ovis/pull/3845))
- A trial way to add a Linux machine to an Ovis account by one pasted line, under the fleet preview
  (`scripts/join/`, not shipped by any release or installer): the line fetches `join.sh` and runs it
  only if its SHA-256 is the one the line names; `join.sh` checks every file of its kit against the
  kit's `SHA256SUMS` before it uses it, asks before it changes anything, installs a machine profile
  server (`OVIS_PROFILE=machine`, `OVIS_PREVIEW=fleet`) for the user who runs it into
  `~/.local/share/ovis-machine` with one systemd user unit, and runs `add` for it. It never uses
  root or sudo. Its printed undo line, and the roll back after a refusal or an interruption (Ctrl+C,
  TERM or a dropped connection), remove what it made: its unit, its server, its folder, lingering
  if it turned that on (or say how to turn it off when that fails), and the empty folders it made
  on the way. It names the account the machine is in, as the add shows it, and never calls that
  account yours.
  ([#3973](https://github.com/devswha/ovis/pull/3973))
- The machine profile (a preview) answers `GET /api/machines` with its own machine alone, under the
  machine's host name and with its terminals, so a phone that opened it through the relay lists its
  workspaces instead of "Loading PCs…" under an error. While its herdr is down the machine is listed
  with the reason its health gives. Every other route under `/api/machines` stays unavailable in the
  profile: it manages no other PC. A herdr read that fails on that list or on `/api/session` is
  answered with the reason the profile's health gives, or a fixed sentence while health gives none.
  ([#3972](https://github.com/devswha/ovis/pull/3972))
- A machine profile, as a preview: `OVIS_PROFILE=machine` beside `OVIS_PREVIEW=fleet` starts
  `ovis-server serve` next to an existing classic herdr, on loopback only, with its own relay
  identity and a state folder of its own (`OVIS_STATE_DIR`). Its pairing gate is closed from the
  first start, a Tailscale identity header lets nobody in, and engine updates, runtime changes,
  Portal, LAN HTTPS and direct connections are unavailable in it. Its TCP port answers only that it
  is alive, and `OVIS_TOKEN` is ignored there; its owner reaches it on the unix socket `serve.sock`
  in its state folder, which only that account can open. A forwarder the owner puts in front of
  that socket is the owner's own exposure: its clients are taken for the owner. It does not start
  on Windows. Without `OVIS_PREVIEW=fleet` it says what to set and exits before it touches its
  state folder. A profile starts only on a state folder that is empty or that it marked itself
  (`machine-profile.json`), not on one another server wrote to before it. An ordinary server
  started with `OVIS_PREVIEW=fleet` holds a lock file `serve.own` in its state folder (not on
  Windows) and does not start on a folder a running profile holds; without the preview it takes no
  lock. The machine profile stays a preview.
  ([#3938](https://github.com/devswha/ovis/pull/3938))
- The setup guide has a Phone and alerts step: turn alerts on for this computer, choose which events alert
  you, send a test alert that shows at once (in the desktop app too), and connect your phone beside it.
  Done lists the phone and the alerts chosen.
  ([#3894](https://github.com/devswha/ovis/pull/3894))
- The setup guide has a theme step after the coding agent: System, Light or Dark, and a theme for that
  mode from cards drawn in its colours, the app changing behind the dialog as you pick. Its head now lists
  the steps, and Done shows the theme chosen.
  ([#3885](https://github.com/devswha/ovis/pull/3885))
- After the setup guide, the sidebar's foot says what setup has left (Setup: 1 left) until it is done or
  hidden, and opens the guide at that step. A first run's agent also brings three short hints, one at a
  time: Chat and Terminal, where a waiting agent shows, and how to start another.
  ([#3907](https://github.com/devswha/ovis/pull/3907))
- The entry format of an account's signed list: a library with its test vectors and a page that
  describes it ([docs/account-list.md](docs/account-list.md)). No released part of Ovis reads or
  writes the format yet, so Ovis behaves as before.
  ([#3997](https://github.com/devswha/ovis/pull/3997))
- The anonymous usage counts now say, once a day has ended, how often the app's buttons were used
  that day: chat sends, the composer's buttons, the agent inbox, switches between chat and terminal
  (by kind of agent and by where they were asked), and a few actions by button, menu, shortcut or
  palette, and which of these controls were shown, each as a rough range and narrow and wide screens
  apart, never what was typed, which pane or what time of day, and an action on a pane only on this
  PC's own panes.
  ([#3922](https://github.com/devswha/ovis/pull/3922))

### Changed
- Under the fleet preview (`OVIS_PREVIEW=fleet`, in the environment or in the plugin's settings
  file, as the server it starts reads it), `ovis add` without `--approve` signs in and shows its QR
  code at a terminal only: where its output or its input is not one, `--print` included, it
  says that it needs a terminal and exits 1 instead of starting the sign-in. After the sign-in it
  names the account that signed in and waits for Enter before it lists this PC in that account and
  shows the QR code; any other line, or the end of the input, shows no code, lists nothing and
  exits 1. Under the preview too, the app the server pairs with (`OVIS_RELAY_APP_URL`) replaces
  `app.ovis.sh` in what `ovis add` and `ovis link --code` print, and `OVIS_CLI_NAME` replaces
  `ovis` in the commands `ovis add` says to run. With `OVIS_PREVIEW` unset, `ovis add` (also
  `link` and `login`) behaves as before.
  ([#3955](https://github.com/devswha/ovis/pull/3955))
- A signed-in device that opens a QR code marked as one whose PC checks new devices with the Ovis
  account now, once Add and pair is pressed, lists the PC in its account if needed and has the account
  check it before it pairs. The account decides, and each such add counts toward the account's limit
  on adds. When the account
  does not confirm it, nothing is paired, the code is not used, and the screen says what to do. Every
  other QR code pairs as before.
  ([#4169](https://github.com/devswha/ovis/pull/4169))
- Add a connection → Ovis relay also lists the PC in the signed-in account beside its QR code when the
  PC made that code for this account and the account does not list the PC yet; the listing never
  holds the code up.
  ([#4169](https://github.com/devswha/ovis/pull/4169))
- A PC that `ovis add`, or adding the PC from its own page, set up for an Ovis account takes its
  first member from that account. A device signed in to another account that pairs with the PC's
  code is refused when it links, at once, and the code stays good for a device of the right
  account. When the account you use has changed since the PC was set up, run `ovis add` on the PC
  again and sign in with the account you use now; the PC's answer to the refused device says the
  same.
  ([#4169](https://github.com/devswha/ovis/pull/4169))
- With `OVIS_HC_BIN` set, Ovis runs only that herdr-core: when it does not answer, the server says
  so and stops instead of running another hc it finds.
  ([#4171](https://github.com/devswha/ovis/pull/4171))
- The desktop app's own herdr-core now gets 10 seconds instead of 3 to answer as the server starts.
  When it still does not answer, Ovis looks for another hc in the usual places as before, and says
  so: the server's log names both.
  ([#4171](https://github.com/devswha/ovis/pull/4171))
- With the sidebar shown on a wider window, the Ovis mark at its top left is the one way into the
  agent inbox: the Open agent inbox row above Settings and the same item at the end of More are
  gone there. A phone and a collapsed sidebar, which draw no mark, keep them.
  ([#3954](https://github.com/devswha/ovis/pull/3954))
- The machine profile (a preview) answers a failed herdr call with its own code and sentence, in
  its HTTP answers and its error, submit and pending frames: the bridge's own error codes and the
  herdr codes the app acts on are kept, any other is `herdr_error`, and such an answer is never
  stored. A layout answer keeps the reasons the app acts on and gives `herdr_error` for any other.
  A pane herdr could not restore keeps its `restore_error`, in one sentence of the profile's own,
  and a move herdr did not make says where it left the pane. An ordinary server answers as before.
  ([#3982](https://github.com/devswha/ovis/pull/3982))
- `ovis-server` does not start on a state folder that holds a machine profile's marker
  (`machine-profile.json`): it names the folder, says to give it another `OVIS_STATE_DIR`, and
  exits. A machine profile writes that marker into the folder it is started on.
  ([#3938](https://github.com/devswha/ovis/pull/3938))
- A Markdown link's text now ends at its first `]`: `[docs](https://x.dev/a](https://y.dev/b)` links
  `docs` to `https://x.dev/a](https://y.dev/b`, where it linked `docs](https://x.dev/a` to
  `https://y.dev/b`.
  ([#3998](https://github.com/devswha/ovis/pull/3998) by @EtaoinWu)
- A numbered list whose numbers do not count up shows them as written, instead of renumbering
  them from its first: `1.` then `4.` reads 1 and 4, `1.` `3.` `2.` reads 1, 3, 2, and an agent's
  slip (`1.` `2.` `3.` `5.`) shows as typed. This holds wherever Markdown is drawn: chat messages
  and replies, the file viewer's Markdown preview, omp question cards and release notes. A list
  begun all one number (`1.` `1.` …) still counts up, and an omp question card whose list omp
  renumbers on its screen stays as omp draws it.
  ([#3941](https://github.com/devswha/ovis/pull/3941) by @mdobro)
- A single todo row from Claude Code or Codex, opened, shows its items with the same status marks as
  a Plan run.
  ([#3934](https://github.com/devswha/ovis/pull/3934) by @ViFigueiredo)
- A phone's open workspace list has the Ovis mark where its X was: it opens the agent inbox, and the
  list's foot keeps only the Settings gear, without the Open agent inbox and Change PC rows. The list
  closes by a tap beside it, a swipe, Back or Escape, and a screen reader still finds Close workspace
  list in it. In the phone app and on the hosted relay, Change PC is the last row of Settings' list.
  ([#3961](https://github.com/devswha/ovis/pull/3961))
- A pi or Command Code chat whose agent is still working no longer reparses the whole running
  task on every refresh: as for OMP, OMO, Claude and Codex chats, a refresh still reads the running
  task but parses only the records written since the last one (a rewritten file, or one dropped
  from the cache, is parsed again). Within each read of its metadata, pi looks a model's context window up once instead of
  once per answer.
  ([#4122](https://github.com/devswha/ovis/pull/4122))
- The herdr plugin's launcher no longer starts a checkout that runs from source without a finished
  build (no packages, no built client, or a build that did not finish), unless `OVIS_FROM_SOURCE=1`
  or an earlier start or build step chose the sources for this version: it says what is missing and
  the command that builds it. Without such a choice, a finished build of another version still
  starts, with a notice that names both versions and the command that rebuilds it, and so does one
  of another commit, with that notice only where git can read the checkout's commit.
  ([#3940](https://github.com/devswha/ovis/pull/3940))
- Under the fleet preview, with `OVIS_PROFILE=machine` (both in the environment or in the plugin's
  settings file, as the server it starts reads them), the plugin reaches a machine profile through
  its owner socket, `serve.sock` in its state folder, which the profile records there
  (`serve.lock/http.json`), as `http://localhost` and with no token, instead of its TCP port, which
  answers liveness only. Its health check (as `status`, `start`, `phone`, `phone-setup`, `pair` and
  `add` make it) and the requests of `add` (also `link` and `login`), `pair` (also `--approve`) and
  `phone-setup` go there, and a command keeps the door its health check passed on for all its
  requests. The plugin takes the socket only when the state folder passes the profile's own check
  and `serve.sock` is a socket this account owns, and reads the record only as a regular file of
  at most 4 KiB. A profile whose herdr does not answer counts as running, and `status` adds
  `engine: down` with the profile's reason. With both, the server counts as running only when it
  answers on that socket: without a readable record that names it (`door: 1`), or a socket the
  plugin takes, it is not running and the plugin sends it nothing. `start` does not start a machine
  profile: with none answering on that socket it spawns nothing, says how one is started
  (`OVIS_PROFILE=machine`, `OVIS_PREVIEW=fleet` and a state folder of its own for `ovis-server serve`)
  and exits 1. `pair` starts no pairing for a profile, and `phone` and `phone-setup` show no address
  and change nothing of Tailscale: each says that a phone reaches the profile through the Ovis relay
  only, with `ovis add` or `ovis link --code`. Without the preview or without
  `OVIS_PROFILE=machine`, the plugin uses the TCP port as before.
  ([#3965](https://github.com/devswha/ovis/pull/3965))
- Ovis no longer reads its paired-device list or its push keys from a file or folder that belongs to
  another account on the PC, and it takes away other accounts' write access to its own. A state folder
  an older version left group-writable keeps working.
  ([#4170](https://github.com/devswha/ovis/pull/4170))
- The code of the QR code on Add a connection's relay tab pairs a device through the relay only.
  Sent to the PC's own address it is answered as a wrong code is, and the QR code stays good.
  ([#4169](https://github.com/devswha/ovis/pull/4169))
- A device that scans the QR code of Add a connection's relay tab is a device of the PC once it has
  linked itself into its Ovis account, which a signed-in app does by itself right after it pairs.
  Until then it is in no device list and reads nothing of the PC, and one that has not linked
  within 30 seconds is dropped, so a device that is signed in to no account no longer stays paired
  through that QR code: sign in on it first, or pair it from Phones and devices. The code now takes
  five scans instead of one, and ends when the PC has joined an account. Any other relay QR code
  or pairing link asked for while that one is up gets a code of its own, which ends it.
  ([#4169](https://github.com/devswha/ovis/pull/4169))
- Add a connection's relay tab offers its QR code once an Ovis account is named for the PC: after
  someone signed in on the PC's own page and added it to their account, or ran `ovis add` on it.
  On a PC where nobody has signed in, the tab asks for the sign-in first.
  ([#4169](https://github.com/devswha/ovis/pull/4169))
- The setup guide opens on the coding agent step, with no welcome screen and no sign-in box of its own: sign in
  from Settings. Set up later at the foot of each step closes it, and Setup: N left in the sidebar brings it back.
  A thin bar shows the steps, and Done's Start opens your first workspace. Nothing is read or turned on before
  you press Continue.
  ([#3962](https://github.com/devswha/ovis/pull/3962))
- Phone and alerts is a short numbered path: get the app from the App Store or Google Play, pick how to
  connect (from anywhere, the same Wi-Fi or Tailscale), and scan its QR code. The other ways to connect
  wait behind Other ways.
  ([#3962](https://github.com/devswha/ovis/pull/3962))
- Every line of the guide and of the first-start hints is shorter and plainer, in all four languages.
  ([#3962](https://github.com/devswha/ovis/pull/3962))
- On Two lines, a workspace row in the sidebar now leads with the workspace's name, as herdr's own
  sidebar does, and says what its pane is on in the dim line under it.
  ([#4129](https://github.com/devswha/ovis/pull/4129))
- The anonymous usage counts notice shows once more and says so; nothing new is counted or sent
  before it has been shown, and Turn off still stops every count.
  ([#3922](https://github.com/devswha/ovis/pull/3922))
- On a phone or tablet, a quick flick in the terminal keeps scrolling after the finger lifts and
  slows to a stop, as a page does, so far-back history no longer takes swipe after swipe; touching
  the terminal stops it. A slow drag still ends where the finger does.
  ([#3841](https://github.com/devswha/ovis/pull/3841))

### Fixed
- Chat shows the model and effort Antigravity names in its status row, instead of a blank pill.
  ([#4032](https://github.com/devswha/ovis/pull/4032) by @infowolfe)
- Tapping an alert in the Android app opens the chat it is about, on the PC that sent it, instead
  of whatever page was open last.
  ([#3935](https://github.com/devswha/ovis/pull/3935) by @mdobro)
- Switching PC in the Android app, an alert's tap included, no longer loses the unsent text of a PC
  whose server names no herdr lifetime: it waits in Recover unsent text for when you come back.
  ([#3935](https://github.com/devswha/ovis/pull/3935) by @mdobro)
- On the herdr-core runtime, a DeepSeek Harness (`dsh-tui`) pane shows its chat again instead of
  only the terminal: its session is read from the dsh-tui host process that runs below the
  `dsh-tui` launcher in front.
  ([#4121](https://github.com/devswha/ovis/pull/4121))
- On herdr, on Linux, a Claude pane whose Claude runs inside a sandbox wrapper (bubblewrap through
  `@anthropic-ai/sandbox-runtime`, say) shows its chat when the wrapper's processes carry herdr's
  agent hint `HERDR_AGENT=claude` and herdr has the session the wrapper reported. herdr-core, which
  names only the first process in front, keeps the terminal for such a pane. The chat is read
  from the store the wrapper hands Claude (`CLAUDE_CONFIG_DIR`) instead of `~/.claude`. When the
  hinted processes name different stores, or no session is reported, the pane keeps the terminal.
  ([#4121](https://github.com/devswha/ovis/pull/4121))
- Any agent's chat (Claude Code, Codex, agy, cmd and the rest) shows herdr-core's notes, a child
  terminal's report or hc saying a child exited or is blocked, as a notice instead of the person's
  message with its `<hc>` tags.
  ([#4050](https://github.com/devswha/ovis/pull/4050) by @jimbb)
- A chat's tool row names an MCP tool by its server and tool (`HomeAssistant get_entity_state`)
  instead of its raw id (`mcp__claude_ai_HomeAssistant__get_entity_state`), which stays in the
  row's title and its opened detail.
  ([#4012](https://github.com/devswha/ovis/pull/4012))
- A message sent from Chat that the agent never records (it failed the turn before writing it: a
  sign-in lapsed, a model gone) no longer vanishes after a minute. Once the agent is at rest, it stays
  under the conversation as "Not in the conversation", with Open Terminal, where the agent's error is,
  and a Dismiss button; a reload of the tab keeps it.
  ([#3738](https://github.com/devswha/ovis/pull/3738))
- A sent message waiting for a working agent to take it now keeps its bubble for up to ten minutes,
  not one, before it goes.
  ([#3738](https://github.com/devswha/ovis/pull/3738))
- A Claude Code turn that ends on an API error (a rate limit, a cooldown, an overloaded model) now
  reads at rest in the sidebar, not as a finished DONE, and sends the failure alert instead of a
  finish alert. A retry that gets through afterwards finishes the turn as before.
  ([#3949](https://github.com/devswha/ovis/pull/3949) by @fivetaku)
- A Claude Code approval that its automatic safety check held ("Claude Code's automatic safety check
  flagged this action, so the action hasn't run") gets its Yes / No card again. Claude Code draws
  that approval without option numbers and with the cursor on No, so the card did not appear and
  the chat could not answer it while Claude waited.
  ([#3797](https://github.com/devswha/ovis/pull/3797) by @Haeminway1)
- Resumed Codex sessions using a project-local store can open Chat even when Codex has closed
  its state database and holds only the conversation and its writer lock.
  ([#3825](https://github.com/devswha/ovis/pull/3825) by @rocking5566)
- Codex's update menu is shown as a card you can answer, and a message queued before it waits
  for you to send it instead of being typed into the install.
  ([#4018](https://github.com/devswha/ovis/pull/4018))
- Large PC rosters reuse matching pane fields in agent rows on clients that request the compact
  format, reducing duplicate state sent over HTTP and machine-event WebSocket/SSE connections.
  Older clients and bridges retain their existing full agent rows.
  ([#3946](https://github.com/devswha/ovis/pull/3946) by @cheol-95)
- The finished agents kept across a restart, and the plugin's record of the server it started
  (`server.pid`, `server.owner`), are now flushed to disk before they replace the old file, so a
  power cut or forced shutdown right after a write can no longer leave them empty. On Windows the
  folder itself is not flushed.
  ([#3948](https://github.com/devswha/ovis/pull/3948) by @fivetaku)
- A picture from a conversation, opened in a tab of its own, is now shown under the same content
  rules as a file.
  ([#3915](https://github.com/devswha/ovis/pull/3915))
- On a herdr-core PC, a pane whose window did not have the focus (another app in front, the Mac
  app in the background) drew the terminal at its own size while the program drew for another
  one, so an agent's live block left old copies stacked at the top of the view. Such a pane now
  draws at the terminal's real size, and sizes it to its window again once it is used.
  ([#4125](https://github.com/devswha/ovis/pull/4125))
- DeepSeek Harness questions (`ask_user_question`) show in Chat as a question card with their
  options, descriptions, a typed answer and multiple choice, instead of the screen's last lines
  with only Enter and Esc. A batch of questions steps back and forward like the other agents'.
  ([#3992](https://github.com/devswha/ovis/pull/3992) by @jimbb)
- When a PC turns away the first link of a device that paired from such a marked code (its code ended,
  it is set up for another account, or the account did not confirm the device), the device says so in
  plain words and forgets that pairing. A machine that makes no pairing code by itself says so too.
  ([#4169](https://github.com/devswha/ovis/pull/4169))
- In chat, Send now on a Grok pane sends the message at once when Grok queued it behind a turn at work and
  Grok's screen shows it as the only row of a queue that was empty before it: one more Enter on Grok's empty
  prompt, which ends the turn at work. This holds also when another client started that turn just before the
  send. When rows were queued in Grok before or after it, Grok's prompt holds typed text, or Grok runs in
  minimal mode, nothing more is pressed: the message stays queued in Grok, and its row says so and offers no
  second Send now. When Grok's screen does not show where the message went (an approval card, no queued row, a
  failed read), nothing more is pressed and the row asks you to check the terminal. A plain Send to a working
  Grok still queues behind the turn.
  ([#3959](https://github.com/devswha/ovis/pull/3959) by @infowolfe)
- On a herdr-core core, an agent started from an hc template (which hc runs as `sh -c "<command>"`)
  gets its chat instead of only its terminal screen: Ovis reads the program the shell runs below it.
  ([#4053](https://github.com/devswha/ovis/pull/4053) by @jimbb)
- A terminal page key pressed while the terminal reads its scroll position is no longer lost when
  that read is slow, as long as the read answers within about 3 seconds. Over a program's own
  screen the key goes to the program.
  ([#4046](https://github.com/devswha/ovis/pull/4046))
- A terminal tab that waited while another app had its pane open no longer loses, without a word,
  the keys typed as it takes the pane back, before its screen is drawn again: they reach the pane
  once it takes input, and until then are refused with a notice, as a password typed then would be.
  ([#4031](https://github.com/devswha/ovis/pull/4031))
- On herdr-core, arrow keys in a terminal respond at once again. An arrow pressed within about 3
  seconds of typing used to wait out that pause before the program saw it.
  ([#4020](https://github.com/devswha/ovis/pull/4020) by @najy97)
- herdr-core: a pane the Herdr app sizes in pixels (a status footer, say) keeps about its size in
  Ovis instead of taking half the tab.
  ([#4011](https://github.com/devswha/ovis/pull/4011))
- On a herdr-core server, a workspace on a linked git worktree is drawn under its repository's
  workspace with the worktree icon, as on herdr, also when the Herdr app arranges the core or the
  checkout was made outside Ovis (`git worktree add`, an agent's own worktree). As on herdr, such a
  workspace (any workspace inside a git repository, a home folder kept in git included) now opens a
  new tab, and looks up Earlier sessions, at the root of its checkout rather than in its pane's
  subfolder.
  ([#3833](https://github.com/devswha/ovis/pull/3833))
- Chat opens a conversation whose transcript sits on a file system that numbers files past 2^63
  (some NFS servers) instead of answering "could not be read; try again shortly" on every retry.
  ([#4119](https://github.com/devswha/ovis/pull/4119))
- An install that finishes while another waits for it no longer fails with "Directory not empty": the
  waiter could take the install lock between the removal of the holder's pid and of its folder. The
  lock now leaves in one rename, and the next install removes one left by a run cut off meanwhile.
  ([#3905](https://github.com/devswha/ovis/pull/3905))
- On Windows, `install.ps1` run again with `OVIS_REF` over a branch no longer stops Ovis to rebuild
  it while the release cannot be reached and the checkout keeps no release binary the launcher runs
  without it: if that build failed too (offline), herdr could not start Ovis again until the release
  was back. It says so, and nothing is stopped or changed. The commands it prints to build the
  checkout, and to find a server that may still run from it, work for a folder whose name has an
  apostrophe (`C:\Users\O'Brien\...`) or brackets, and the steps after a build during which the
  checkout moved to another version are one command per line.
  ([#3950](https://github.com/devswha/ovis/pull/3950))
- An Ovis the installer put in place reports its version again: Settings and `/api/updates` showed none
  for it, so the scheduled Windows install check failed against v0.5.4.
  ([#4001](https://github.com/devswha/ovis/pull/4001) by @sskys18)
- A SIGTERM or SIGHUP that reaches the herdr plugin's launcher just as it starts its command is now
  passed on to that command, instead of ending the launcher and leaving the command running. The
  same holds for `ovis tui` starting its terminal client, and for a command handed on to the
  release Settings → Updates installed. A build from source stopped that way starts no further
  step, even when the step it reached had already ended.
  ([#3944](https://github.com/devswha/ovis/pull/3944))
- `ovis link` run from a checkout passes a SIGTERM or SIGHUP that comes while it starts the
  installed release on to that release, which takes its code back, instead of ending and leaving
  the release's link running without it.
  ([#3808](https://github.com/devswha/ovis/pull/3808))
- A Copilot pane's session is read again from its log when the log is cut back to the lines it
  had before a half-written one, also when the cut comes within the same instant as that line.
  ([#3808](https://github.com/devswha/ovis/pull/3808))
- Markdown previews and chat messages read a link with a title (`[docs](https://x.dev "Docs")`)
  as a link, whose title shows when the pointer rests on it.
  ([#3998](https://github.com/devswha/ovis/pull/3998) by @EtaoinWu)
- The move to herdr-core types no exit command into an agent that took work, or switched to another
  conversation, while the move checked its input box: the box and then the agent are read once more
  as the last thing before the keys. A move stopped this way says why ("An agent started working
  again.") and no longer lists an agent it never typed into as left behind.
  ([#4111](https://github.com/devswha/ovis/pull/4111))
- A chat send to Oh My Pi (18.14 and later, default theme) is refused while its own input box in the
  terminal holds typed text, as for GJC, pi and the others, instead of being joined to that text and
  sent as one prompt. Text in a theme colour that was not recorded is still sent over, as before.
  ([#3835](https://github.com/devswha/ovis/pull/3835))
- An Oh My Pi pane on macOS whose sessions moved to the XDG folders (`omp config init-xdg`) shows
  its chat again, as it already did on Linux.
  ([#3832](https://github.com/devswha/ovis/pull/3832))
- Resume lists Oh My Pi sessions from the folder Oh My Pi writes them to when `XDG_DATA_HOME`,
  `PI_CONFIG_DIR` or a profile moves it, not only from `~/.omp/agent/sessions`.
  ([#3832](https://github.com/devswha/ovis/pull/3832))
- An OpenCode pane at its home screen, before the first prompt, now shows the chat's greeting instead
  of "Conversation unavailable", as long as nothing suggests it shows a session: it was started with
  no `--continue`, `--session` or `--prompt`, and its folder has no session newer than the pane's
  OpenCode.
  ([#4013](https://github.com/devswha/ovis/pull/4013))
- An opencode session's todo list shows in the turn's work block with its "n/m done" summary: its
  `todowrite` tool was not read as a todo tool.
  ([#3934](https://github.com/devswha/ovis/pull/3934) by @ViFigueiredo)
- The `ovis` command runs a command its install does not know yet with the update Settings → Updates
  installed, instead of printing its usage.
  ([#3872](https://github.com/devswha/ovis/pull/3872))
- A chat message sent while a new workspace's first message still waits for its agent to start is
  refused, not queued, when its page left the pane and came back before the message was taken up.
  It used to be queued and sent on its own later.
  ([#4109](https://github.com/devswha/ovis/pull/4109))
- A first message that nobody will send on its own is shown as held from the start. Other pages
  attached to its pane used to see it as queued for a moment first.
  ([#4109](https://github.com/devswha/ovis/pull/4109))
- A queued chat message whose page left the pane, or whose pane's terminal restarted, while the
  message was being sent is held for Send now also when the agent only put that send off. It used
  to go back to "queued" until the next turn's end, though it could no longer be sent on its own.
  ([#4106](https://github.com/devswha/ovis/pull/4106))
- A new workspace's first message is held, not sent on its own, when the page that asked for it
  switched to watching, or opened the pane and left it, while the workspace was made and its agent
  launched. It is held too when the pane's terminal restarted meanwhile.
  ([#4106](https://github.com/devswha/ovis/pull/4106))
- On a phone, a tab split into several panes says which pane is open: it shows that pane's name,
  agent mark and place (`1/2`, which the header's tabs already showed, now in the row under the
  header too), and a tap on the open tab lists the tab's panes to pick another. Before, the tab kept
  the tab's name and its first agent's mark whichever pane was open, and only its `⋯` listed the
  others. A held press in the header's tabs no longer lists the panes twice.
  ([#4127](https://github.com/devswha/ovis/pull/4127))
- A chat message to Pi that ends in a backslash is sent instead of staying in Pi's input box, so
  its bubble no longer waits on "waiting for transcript" and holds later messages behind it.
  ([#4100](https://github.com/devswha/ovis/pull/4100) by @ricardofelixb)
- With the pi-powerline-footer extension, a chat send to Pi no longer joins text already typed in
  Pi's input box: the box is recognized in that layout, so the send waits with the usual notice.
  ([#4101](https://github.com/devswha/ovis/pull/4101) by @ricardofelixb)
- The herdr plugin's stop and status actions run the checkout's own stop and status whenever the
  release's compiled server cannot be had, also while the release cannot be reached, so an Ovis
  running from that checkout can still be stopped.
  ([#3940](https://github.com/devswha/ovis/pull/3940))
- The herdr plugin's launcher no longer fails on every command where git is not on PATH. Such a
  checkout runs from source, saying why: the release's compiled server is taken only for sources git
  can show it was built from. It does so without asking the release, so an already built checkout
  also starts while the release cannot be reached; one whose build is not complete is not started,
  and the launcher says how to build it.
  ([#3929](https://github.com/devswha/ovis/pull/3929))
- The herdr plugin's `stop` and `status` work in a checkout whose package install was cut off, so a
  server that runs from it can still be stopped: they no longer load the QR code's, the relay's or
  the account's packages. The commands that need them fail there before they change anything: no
  pairing code is replaced and nothing is published to Tailscale.
  ([#3953](https://github.com/devswha/ovis/pull/3953))
- Phone setup run from a checkout passes a SIGTERM or SIGHUP, and on Linux and macOS a SIGINT, on to
  the installed release it starts, instead of ending and leaving that release running in the pane.
  Link and the other commands handed on to that release now pass a SIGINT on too.
  ([#3953](https://github.com/devswha/ovis/pull/3953))
- When a command the herdr plugin's launcher runs is ended by a signal other than SIGHUP, SIGINT or
  SIGTERM, the launcher now exits with 128 plus that signal's number (137 for SIGKILL), not 128.
  ([#3953](https://github.com/devswha/ovis/pull/3953))
- A theme imported or picked just as a save of shared settings is answered is no longer
  replaced by the value from before the change.
  ([#4149](https://github.com/devswha/ovis/pull/4149))
- A pin or an alert mute made just as another browser's change arrives is no longer undone.
  ([#4149](https://github.com/devswha/ovis/pull/4149))
- A save that fails while another browser's newer change is on its way no longer overwrites
  that change when it is tried again.
  ([#4149](https://github.com/devswha/ovis/pull/4149))
- After a restart of the Ovis server or a lost connection to a PC, browser tabs no longer retry
  their connection in lockstep: from the 4 s step of the reconnect backoff on, each tab's delay is
  jittered. The shorter first steps stay as they were, so a short restart still goes unnoticed.
  ([#3942](https://github.com/devswha/ovis/pull/3942) by @pt-act)
- A Mac connected as a remote PC offers its running herdr sessions and accepts a chosen one: since
  0.5.2 it offered none and refused a chosen session, though its herdr was running and answering.
  ([#3943](https://github.com/devswha/ovis/pull/3943))
- A file opened from another PC is drawn as a page only when that PC sends it as HTML: a picture
  such as an SVG opens as a plain file, and every such page gets the same
  no-network rules as a page from this PC, whatever rules it brings.
  ([#3913](https://github.com/devswha/ovis/pull/3913))
- A device of the account now gets Join at once, not Add with a number to type, for a machine another
  device already put in the account (`ovis add` with a QR code) once it has come by the account
  service, and Add's number screens offer Ask to join for a machine that shows no number.
  ([#4022](https://github.com/devswha/ovis/pull/4022))
- Scrolling a terminal (for example the Jump to bottom button appearing) no longer restyles every
  element of the terminal's pane: two Settings style rules made Chrome and Edge recompute styles
  for the whole pane on any change inside it, even with Settings closed.
  ([#4167](https://github.com/devswha/ovis/pull/4167))
- On Two lines, a workspace row whose shell sits in its home folder leads with the workspace name
  again. It no longer leads with the shell's `~` title.
  ([#3975](https://github.com/devswha/ovis/pull/3975) by @adnankassem)
- Desktop sidebar menus stay open and follow their row when a status badge appears or the chat
  scrolls, and close when the row scrolls out of view.
  ([#4165](https://github.com/devswha/ovis/pull/4165))
- The anonymous usage counts keep nothing before their notice has been shown: a visit from before it is
  no longer recorded and sent afterwards, and the settings are kept only from its acknowledgement on.
  Turning the counts off deletes everything not sent yet, the settings snapshot included, so nothing
  captured before is sent when they are turned on again: an install or update message still owed goes
  then without settings until a browser tells them again, and without the version it replaced.
  ([#3926](https://github.com/devswha/ovis/pull/3926))
- Two Ovis servers on one state folder no longer undo each other's anonymous usage counts changes: they
  take turns through a lock file, a change that cannot wait for the other is not recorded rather than
  written over it, turning the counts off always goes, and a lock left by a stopped server is taken over.
  ([#3951](https://github.com/devswha/ovis/pull/3951))
- Switching a pane from Chat to Terminal shows the terminal's newest rows, unless text is selected
  in it; on a classic herdr server, whose view is shared with its other clients, the view stays
  where it was and Jump to bottom shows. A terminal peek also opens on the newest rows, including
  when it is opened again after reading up.
  ([#3967](https://github.com/devswha/ovis/pull/3967))
- The Jump to bottom and Jump to latest buttons, and the chat's New messages pill, have a visible
  edge in every theme, hovered too. They used to blend into the terminal and the chat behind them.
  ([#3967](https://github.com/devswha/ovis/pull/3967))
- Under load, a long mouse wheel over the terminal's history on a mirrored pane or while an OmO question is open
  (and a phone's swipe there) no longer stops a few lines short of where it was asked and stays there until the next
  wheel.
  ([#4166](https://github.com/devswha/ovis/pull/4166))
- Ctrl+C pressed the instant `ovis tui` starts no longer ends the command and leaves the terminal
  client running behind it.
  ([#3895](https://github.com/devswha/ovis/pull/3895))
- When the connection drops before the bridge confirms a key sent as a password (at a masked
  prompt, or as a pane taken back from another app's hold is drawn), the terminal now says a key may
  not have reached it, on a bridge that confirms keys (by receipt, or by ping on an older one).
  Nothing of the key itself is kept in the browser.
  ([#4034](https://github.com/devswha/ovis/pull/4034))
- A sign-in code sent twice at once (from two tabs, or a double click) is typed into the account's
  sign-in only once: the second is refused until the sign-in has answered the first.
  ([#4114](https://github.com/devswha/ovis/pull/4114))
- Ovis for Windows shows an Ovis server that `install.ps1` installed (the release's compiled server,
  0.5.4 and newer) as running when it answers, instead of "Not running" with a Start that failed
  with "Could not stop the Ovis server". The app now runs that install's own commands (its
  `run.ps1`) for the status, Start, Restart, Remove and the phone address. Start reads the PC again
  first: a server that runs by now (started from herdr or a terminal since the window last looked)
  is shown as running, not stopped and started again under the people using it.
  ([#4005](https://github.com/devswha/ovis/pull/4005))
- On Windows, installing a branch or a commit with `install.ps1` (`OVIS_REF`) builds it from its own
  sources, as `install.sh` does, instead of failing with "Cannot find module" while herdr runs. Running
  it again with `OVIS_REF` naming that branch or commit builds a branch an earlier install left on the
  release's binary from source. A build that fails or is cut off (Ctrl+C, a closed window, a restart)
  is built again by the next run, also one cut off while it installed its packages or over the
  packages and client of an earlier build: the plugin's launcher now marks a build from source as
  finished only once it is. Before it builds, the installer stops a server of an earlier build that
  herdr's start recorded as running, where the checkout can run that stop. Where a recorded server
  still runs after that (one started by hand among them), or the release's binary kept in the
  checkout cannot run the stop, nothing is built, and the installer says what to stop or remove
  before running it again. `OVIS_REF` naming another branch or commit than the installed one, or a
  branch that has moved since it was installed, is said, and nothing is stopped or changed. So is git
  failing to read the installed checkout's commit, with what git said; for a folder git does not trust
  (owned by another account), with the `git config --global --add safe.directory` command that fixes
  it.
  ([#3902](https://github.com/devswha/ovis/pull/3902))
- `install.sh` and `install.ps1` run again with `OVIS_REF` over an installed Ovis that needs no
  build say the commit it is at and that `OVIS_REF` does not move it, instead of nothing.
  ([#3902](https://github.com/devswha/ovis/pull/3902))
- An OmO pane on a Windows PC shows its conversation in Chat, is marked as OmO in the sidebar and
  gets the same prompt cards as on other PCs. Before, Chat showed only the terminal's text, because
  herdr on Windows names the pane's shell and not the OmO it runs. An OmO that another agent in the
  pane runs as a tool is not taken for the pane's agent.
  ([#4044](https://github.com/devswha/ovis/pull/4044) by @Noobear)
- A Windows PC whose user profile has non-ASCII characters (`C:\Users\홍길동`) connects over SSH.
  Before, its bridge started but the app never found it, and every Connect or bridge update ended
  in "Bridge did not start" with nothing in the bridge's log.
  ([#3853](https://github.com/devswha/ovis/pull/3853) by @tunatuna1002-lab)

### Maintenance
- The desktop app bundles Bun 1.4.4, and the Windows installer installs Bun 1.4.4 where Bun is
  missing or older than 1.4. CI runs on Bun 1.4.4 as well, which the latest oh-my-pi requires.
  ([#4033](https://github.com/devswha/ovis/pull/4033) by @pt-act)
- Contributors no longer sign a Contributor License Agreement: the CLA Assistant check is gone, and
  contributions are accepted under the repository's MIT license.
  ([#4120](https://github.com/devswha/ovis/pull/4120))
- `HERDR_RPC_COUNT=1` counts the server's requests to herdr's socket API per method, event
  subscriptions included, and when the server exits cleanly writes the tally as one line on
  standard error, which a launcher or log capture may save. It is off unless set to exactly `1`,
  and the counts are not sent anywhere.
  ([#3741](https://github.com/devswha/ovis/pull/3741) by @pt-act)
- A TLA+ model of the pending-message lease checks, for every order of events, that nothing of a
  queued, held or first message is typed after its page left. The project skill
  `.claude/skills/verify-pending-lease` says when and how to run it.
  ([#4106](https://github.com/devswha/ovis/pull/4106))
- Self-hosted CI runner: when `selinuxenabled` reports SELinux on (an EL host such as the rented
  server), `run.sh --build-cache` labels the cache and the slots' outboxes `container_file_t` (level
  `s0`) when it starts, so jobs can read the cache and hand in their builds. Before, a cache or outbox
  that was not labelled so refused every hand-in with "Permission denied" and the cache stayed empty.
  A host where the labelling fails runs without the build cache and says so. Every launcher on a
  runner host must be replaced by the new `run.sh` and restarted once its slots are idle: an ordinary
  restart stops the slots' containers and cancels the jobs they run.
  ([#4128](https://github.com/devswha/ovis/pull/4128))
- Self-hosted CI runner: each slot's docker network is now a /28 of the block `10.213.0.0/16`,
  never a range docker picks, and none is removed or made while the kernel has no route to the
  internet. A network docker gave 192.168.0.0/20 at boot, before the LAN's route was up, put its
  bridge on the LAN router's address and took the host offline. A /28 is skipped when a route
  (/8 or narrower; a broader one counts as a default) or an address of the host overlaps it, or
  when docker refuses it; `OVIS_CI_NETWORK_BLOCK` names another block, inside 10.0.0.0/8 or
  172.16.0.0/16. A slot's network that is not a /28 of the block is made again before the slot's
  next container, and left alone while a container is on it. Limits: a kept network is not checked
  again, so a host that later joins a network inside the block needs another block; a host that
  routes all of both 10.0.0.0/8 and 172.16.0.0/16, or has no IPv4 route to the internet (IPv6 or
  a proxy only), or no `ip`, starts no runner and says so. Every launcher on a runner host must be
  replaced by the new `run.sh`, each installed copy keeping its own `PREFIX` line, and restarted.
  ([#4025](https://github.com/devswha/ovis/pull/4025))
- The app can also count, for the anonymous usage counts, how the agent inbox is used and, for new
  workspace, new tab, split, close pane, files, settings, the sidebar and the agent inbox, whether a
  button, a menu, the shortcut or the command palette was used.
  ([#3908](https://github.com/devswha/ovis/pull/3908))
- The app can count, for the anonymous usage counts, chat/terminal switches (by kind of agent and by
  where they were asked), chat sends and the composer's buttons, and the server can send a finished
  day's counts once, only after the notice that says so has been shown.
  ([#3896](https://github.com/devswha/ovis/pull/3896))
- The button counts count an action only where it is taken and does something, once,
  under the way it was taken, and an action on a pane only on this PC's own panes; a count that fails never stops what was
  pressed. Files from More, the sidebar's Settings and New workspace, and a workspace menu's New tab
  are counted too, and an inbox search is counted as it is typed.
  ([#3910](https://github.com/devswha/ovis/pull/3910))
- The telemetry receiver can take a finished day's button counts (`POST /v1/counts`) into a new
  `counts` table, up to 14 days late, dropping any counter name it does not know while keeping the
  rest.
  ([#3891](https://github.com/devswha/ovis/pull/3891))
- `scripts/telemetry-report.ts` reads the button counts too: per width, the share of installs that
  used each counter (with the installs it is a share of) and the middle install's day on the days it
  used it, each install counted once (never a mean), the controls shown, chat/terminal switches by kind of agent
  and by version, and `--html` writes the report as one page.
  ([#3917](https://github.com/devswha/ovis/pull/3917))
- A check of the chat queue's turn gate drives the real `PendingInputs` class through every order
  of its callers' steps and of the events around them, within bounds, and asks that no queued
  message is offered or typed before the turn of the one before it was seen to start and finish.
  The project skill `.claude/skills/verify-turn-gate` says when and how to run it, and what it has
  found.
  ([#4117](https://github.com/devswha/ovis/pull/4117))

## [0.5.4] - 2026-11-15

### Added
- The agent inbox is a mode of its own, on a phone and on a desktop: **Open agent inbox** in the
  More menu and at the sidebar's foot lists every agent as a two-line row, the ones that need you
  first, and a row opens that agent's chat. On a wide window the list stays beside the chat, and
  the terminal is behind the thread's monitor button. **Back to Ovis** returns to the
  workspaces, and the mode has an address of its own (`?app=inbox`), so a reload or a link keeps
  it.
  ([#3824](https://github.com/devswha/ovis/pull/3824))
- A row that needs you says how long it has waited where this device saw the wait begin, and
  otherwise the time of the agent's last message, so every row of the list has a time.
  ([#3824](https://github.com/devswha/ovis/pull/3824))
- Agents list, grouped by state: a group folds from its heading, which keeps its count. The folds
  are kept on the device, Idle starts folded, the selected agent stays in sight under a folded
  group, and the filter opens every group.
  ([#3777](https://github.com/devswha/ovis/pull/3777))
- Every agent row says how long its agent has been in its state (`<1m`, `5m`, `2h`, `3d`). The
  device notes each change it sees, and keeps a time across reloads while herdr's own change
  counter and Ovis's count of the agent's finished turns show that nothing changed meanwhile;
  reading a finished agent does not reset its time, and a state the device did not see begin, one
  that changed while it slept included, shows no time.
  ([#3777](https://github.com/devswha/ovis/pull/3777))
- Antigravity (`agy`) `ask_question` prompts now show as interactive question cards with single
  choice, multi-select checkboxes, custom write-in answers, and Back/Next question navigation, and
  past `ask_question` calls in the chat render their questions and options instead of raw JSON.
  ([#3743](https://github.com/devswha/ovis/pull/3743))
- Close pane can be bound to a key in Settings → Shortcuts and is in the command palette. It has no
  default key, asks first where the pane menu's Close does, and a held key closes one pane only.
  ([#3736](https://github.com/devswha/ovis/pull/3736))
- A Close tab shortcut and command palette action close the open tab, with the same confirmation as
  the tab's menu for a busy tab or a workspace's last one. It has no default key: bind one in
  Settings → Shortcuts.
  ([#3839](https://github.com/devswha/ovis/pull/3839))
- Ovis has a community Discord for questions and chat: Settings → About, the READMEs, CONTRIBUTING,
  the issue chooser and ovis.sh link to it through ovis.sh/discord.
  ([#3734](https://github.com/devswha/ovis/pull/3734))
- `/api/health` tells every caller that gets its full answer (the callers that also see `security`:
  the token, a paired device, the owner's Tailscale or a Portal sign-in, this PC itself while no
  token is set, and anyone on the network while the install is still open with no token and nothing
  paired) the version of the Ovis server it reached (`version`), also when that server runs as the
  compiled server binary.
  ([#3720](https://github.com/devswha/ovis/pull/3720))
- On a desktop, a click on the Ovis logo at the top left of the sidebar opens the agent inbox.
  ([#3846](https://github.com/devswha/ovis/pull/3846))
- The agent inbox on a desktop has a rail at its far left: the Ovis mark at its top goes back to
  the workspaces, and under it are the inbox, a count of the agents waiting for you that opens
  the next one, **Alerts**, **Settings** and the PC with its connection. The rail takes its room
  from the list, so the chat beside it is as wide as before.
  ([#3856](https://github.com/devswha/ovis/pull/3856))
- The agent inbox's rows say what each agent last said ("You: …" when the last words are your own
  message) and, on a phone, how long the agent has been in its state, at the end of its name: a
  working agent since you last asked it, a finished or ready one since its last words, and a
  waiting one since this device saw it begin to wait, which a reload keeps, or otherwise since its
  last message. A finished turn whose last request failed
  is marked and says "Turn failed" in place of Done.
  ([#3779](https://github.com/devswha/ovis/pull/3779))
- Settings → Appearance → More settings → Sidebar → Start in the agent inbox on a phone (off by
  default, this device only): a phone-width window that opens with no pane in its address starts
  in the agent inbox, and one that opens on a pane's address opens that pane's thread there, with
  the list behind its Back. Back to Ovis in More leaves the inbox and a reload stays out of it;
  wider windows start as before.
  ([#3756](https://github.com/devswha/ovis/pull/3756))
- Settings says what each setting does, where you are looking (#3275): rest the mouse on a row, move
  to its control with the keyboard, or tap its name on a phone, and a sentence or two says what it
  changes, what each choice means, and whether it is this device's or every device's. A screen
  reader reads it with the control.
  ([#3758](https://github.com/devswha/ovis/pull/3758))
- A workspace row's menu in the sidebar offers New tab with agent…: it opens the New tab dialog for
  that workspace without switching to it first.
  ([#3838](https://github.com/devswha/ovis/pull/3838))
- `ovis tui`: herdr-core's terminals in your terminal as herdr shows them, with the sidebar of
  workspaces and agents, tabs, splits and herdr's keys, opening where you were last. It fits a
  phone's SSH app and never starts a core on its own. Built from source for now
  ([docs/tui.md](docs/tui.md)).
  ([#3855](https://github.com/devswha/ovis/pull/3855))
- Plan limits also show a Claude account you use only through Gajae Code, from the last report Gajae
  Code keeps of it (for a day), never from its sign-in. It is marked **Recorded by Gajae Code** with
  how long ago, as an account recorded by Oh My Pi is.
  ([#3782](https://github.com/devswha/ovis/pull/3782))
- Plan limits show a Claude account you use only through Oh My Pi. Ovis reads the limits Oh My Pi
  already recorded for it, never Oh My Pi's sign-in, and marks them **Recorded by Oh My Pi** with how
  long ago; a record more than 15 minutes old is dimmed and says it may have changed since. An
  account also signed in with Claude Code is still listed once, and keeps its plan and **Sign in
  again** while the record stands in for its numbers.
  ([#3754](https://github.com/devswha/ovis/pull/3754))

### Changed
- The iPhone app is out on the App Store. ovis.sh and the READMEs link to it with Apple's badge,
  and the beta page keeps TestFlight for trying upcoming iPhone builds early.
  ([#3863](https://github.com/devswha/ovis/pull/3863))
- The first-run setup guide is now a dialog over the app, a 16:9 card with a step at a time: the
  welcome, then your coding agent (the ones installed here, the rest behind Install another agent), then
  Done with Start. Start now, finish setup later still starts your agent two clicks from the welcome, and
  the close button or Escape closes it (Settings → Agents opens it again).
  ([#3861](https://github.com/devswha/ovis/pull/3861))
- Agents list, grouped by state: a heading says its state once, in the state's colour with the
  count beside it, and the rows under it no longer repeat the state mark.
  ([#3777](https://github.com/devswha/ovis/pull/3777))
- Agents list, grouped or not: a row leaves out what would be cut to a few letters after its
  title, a waiting agent's reason and, on One line, its place. On a phone a One line row is one
  line: the title, then the time, with no place. Two lines keeps the place on its second line,
  where the time now ends the line.
  ([#3777](https://github.com/devswha/ovis/pull/3777))
- An agent row's menu says first what a waiting agent waits for, on a line of its own, in a phone's
  sheet and in the menu of a wider screen.
  ([#3777](https://github.com/devswha/ovis/pull/3777))
- The Android app is out on Google Play. ovis.sh and the READMEs link to it with Google's badge.
  ([#3801](https://github.com/devswha/ovis/pull/3801))
- On a phone the `+` for a new workspace is on each PC's own row in the workspace drawer, at the row's
  right end over its rows' status marks, and starts the workspace on that PC, a folded one too. The
  drawer's top row no longer has a `+`, which gives the title its room, and a PC's fold arrow lines
  up with its rows' `…` menu. With one PC, the Host, New workspace is the row that closes its list.
  ([#3820](https://github.com/devswha/ovis/pull/3820))
- In the desktop inbox the search field is always shown at the top of the list, beside the state
  filter and New workspace (in a list too narrow for it, a Search button opens it). The list has
  no foot and no More menu: what they held is in the rail, and **Search panes and actions** is
  in the chat's More menu and under its shortcut. In a window under 769px wide (a phone held
  upright) the inbox is as it was.
  ([#3856](https://github.com/devswha/ovis/pull/3856))
- The one-line installers (install.sh, install.ps1) and the herdr plugin now install the release's
  compiled server and built client instead of building the sources with Bun. Each download is used
  only after the release's manifest verifies against the signing key pinned in the repository and
  every file matches its size and SHA-256; a failed check leaves the installed version untouched.
  The `ovis` command runs that binary and needs no Bun.
  ([#3800](https://github.com/devswha/ovis/pull/3800))
- A browser on the same PC that opens an install with no token, which has never paired a device,
  under another name, such as the PC's hostname or a reverse proxy on that PC that passes its own
  domain, is now asked to pair, as it already was once a device had been paired. Local names
  (`localhost`, `*.localhost`, a `127.x` address, `[::1]`) and this PC's own tailnet name or
  address work as before. Pair that browser, or set `OVIS_TOKEN` and sign in with it.
  ([#3876](https://github.com/devswha/ovis/pull/3876))
- Through `tailscale serve`, a device signed in to Tailscale as this PC's owner gets in without
  pairing only at this PC's full `*.ts.net` name or its `100.x` address. Opened under another name
  (a short MagicDNS name, the IPv6 address, a domain of your own), it is now asked to pair.
  ([#3876](https://github.com/devswha/ovis/pull/3876))
- Paired devices, a token and a Portal sign-in work as before, under any name.
  ([#3876](https://github.com/devswha/ovis/pull/3876))
- A phone shows the workspace's tabs as a row under the header again, one tap to switch tabs.
  Settings -> Appearance -> Tabs on a phone can put them in the header instead, in the title's
  place, which keeps the pane's height and shows about one tab at a time; its arrow, with the tab
  count, still lists them all.
  ([#3776](https://github.com/devswha/ovis/pull/3776))
- Remote PC bundles and the desktop app now run the server as one compiled binary instead of its
  sources on Bun, and each release attaches that binary for five platforms with a signed manifest
  of their SHA-256 sums. Remote PCs are offered a bridge update to bundle 48.
  ([#3739](https://github.com/devswha/ovis/pull/3739))
- Every setting's explanation is rewritten against what the app does, in English, Korean, Japanese
  and Chinese, and the rows that had none (most of Terminal and Alerts, parts of About) now have one.
  ([#3758](https://github.com/devswha/ovis/pull/3758))
- While a setting's sentence is showing, the first Escape closes the sentence and the next one closes
  Settings. That is the case with the mouse resting on a row, with the keyboard moved onto its
  control by Tab or an arrow, and with a sentence a tap opened: closing Settings then takes two
  presses where it took one.
  ([#3758](https://github.com/devswha/ovis/pull/3758))
- The app opens on less data: the files a browser loads before the app can start (the main
  script, the modules it needs at once and the styles) are sent with Brotli's best compression,
  about 150 KB (14%) smaller, where the browser accepts Brotli. A build takes a few seconds longer.
  ([#3860](https://github.com/devswha/ovis/pull/3860) by @nocstah)

### Fixed
- More closes when the button that opened it leaves the page (a Back that takes its screen away),
  instead of staying open over a screen it no longer belongs to.
  ([#3824](https://github.com/devswha/ovis/pull/3824))
- A chat message is no longer pasted onto text already typed in GJC's, Muse's, Qwen Code's, cline's or
  dsh-tui's own input box, nor in an OmO that herdr names Claude Code: the send is refused and the message
  stays in the composer. Text typed in the moment between that check and the paste can still be joined to
  the message. Their placeholders, a GJC draft longer than one row, a box the bridge cannot make out
  (dsh-tui with its command list open), and typed text drawn in a theme colour that was not recorded still
  send as before.
  ([#3752](https://github.com/devswha/ovis/pull/3752))
- A chat message, sent at once or from the queue, is no longer pasted onto text already typed in
  Codex's, pi's or OmO's own input box when it is sent: the send is refused and the message stays in
  the composer until that text is sent or cleared in the terminal. Text typed in the moment between
  that check and the paste can still be joined to the message. Their placeholders, a box the bridge
  cannot make out (pi with its command list open is one), and a terminal drawn without colour still
  send as before.
  ([#3732](https://github.com/devswha/ovis/pull/3732))
- The desktop app on a Mac offers Claude Code, and any other agent, whose folder only `.zshrc`
  puts on PATH: the agent list now reads the PATH an interactive shell sets, as a terminal pane
  does, once per start of Ovis and again on Check again or an install. Settings > Agents says when
  that shell's PATH could not be read, and the shell runs with `OVIS_PATH_PROBE=1` so a `.zshrc`
  can skip lines that start background programs there.
  ([#3723](https://github.com/devswha/ovis/pull/3723))
- A chat message is no longer typed into an agent's own start-up menu. Devin's and Copilot's
  folder trust questions used to take the message's Enter as "Yes, trust", and the message was
  lost. The send is now refused, and the question shows as a card you can answer from the chat,
  also while herdr reports the agent idle.
  ([#3744](https://github.com/devswha/ovis/pull/3744))
- Agents list: opening the folded list shows each agent's time in its state as of now. The times
  stood as they were when the list was folded for up to half a minute, which a phone's drawer,
  where the list starts folded, showed at every opening.
  ([#3804](https://github.com/devswha/ovis/pull/3804))
- In the Android app, Back closes what is open (a sheet, a dialog, a menu, Settings) or goes to the
  pane before, and leaves the app only from the first screen with nothing open: it used to leave
  the app at once, whatever was open. In the app's demo, Back returns to the connect screen. The
  fix comes with the next version of the Android app.
  ([#3763](https://github.com/devswha/ovis/pull/3763))
- The Android app no longer shows a black screen for two minutes on an address that does not
  answer: it says which PC it is opening, with Change PC, and after 20 seconds says that the PC
  did not answer and why that may be, as the iOS app does.
  ([#3735](https://github.com/devswha/ovis/pull/3735))
- The Android app checks that an address is Ovis before it opens it: the address of another web
  server (or of herdr itself) is no longer saved as the PC with no way back. The connect screen
  says what answered instead, and a saved PC that no longer answers as Ovis opens on the error
  page, which has Change PC.
  ([#3735](https://github.com/devswha/ovis/pull/3735))
- When nothing listens at the address, the app now says that Ovis has to run on the PC (herdr
  alone is not enough), that Ovis listens only on the PC itself by default, and that localhost on
  a phone is the phone.
  ([#3735](https://github.com/devswha/ovis/pull/3735))
- The Android app no longer calls a PC unreachable after 20 seconds while its page is still
  arriving over a slow link: it gives up only when nothing came back, says "Slow connection"
  with a progress bar and how much has arrived, and offers Keep waiting when the link stops
  sending. A timeout to a public server no longer blames a home network or the PC's firewall.
  ([#3850](https://github.com/devswha/ovis/pull/3850))
- An OpenCode built-in picked from Chat's `/` menu and sent as it is (`/new`) now runs, instead of
  being sent as a prompt because of the space the menu adds after it. OpenCode's own and plugin
  commands, its built-ins that take an argument, every other agent's commands and anything typed by
  hand still go exactly as written.
  ([#3836](https://github.com/devswha/ovis/pull/3836))
- When Chat cannot read an agent's conversation, it now says why in plain words (none recorded for
  the pane yet, no reader for that agent, the file gone or unreadable, no folder from herdr) and
  offers Open Terminal, instead of only "Conversation unavailable".
  ([#3729](https://github.com/devswha/ovis/pull/3729))
- An API error Claude Code records as its answer (a rate limit, an overloaded or refused request) now
  shows in Chat as a failed request with Claude Code's own words, instead of reading as the answer.
  ([#3749](https://github.com/devswha/ovis/pull/3749))
- A chat send refused over Claude Code's input box no longer offers Send anyway while the box holds
  a paste or an image Claude folded into a placeholder (`[Pasted text #1 +12 lines]`, `[Image #1]`):
  the folded lines were hidden, and sending anyway typed the message behind them and sent both. A
  Send anyway confirmed after such a placeholder came into the box is refused too.
  ([#3737](https://github.com/devswha/ovis/pull/3737))
- A Codex turn that ends in an error (a usage limit, a refused request) now shows Codex's error under
  the message in Chat, open, instead of nothing; and the pane reads at rest, not as a finished DONE,
  with no finish alert. Any agent's turn that ended on a failed request now shows that error unfolded.
  ([#3733](https://github.com/devswha/ovis/pull/3733))
- On Linux, Codex Chat can read a project-local conversation store when the Codex launcher
  does not export `CODEX_HOME`. Ovis recognizes the store only while that process holds both
  its database and an interactive conversation file; an explicit `CODEX_HOME` keeps priority.
  ([#3792](https://github.com/devswha/ovis/pull/3792) by @rocking5566)
- A chat message is no longer typed into Codex's transcript prompt browser (Esc in the transcript
  pager Ctrl+T opens with `[tui] fullscreen_transcript = false`), where its letters moved through
  the earlier prompts and its Enter rewound the conversation to the prompt picked, at any pane width
  where Codex draws that browser's footer.
  ([#3708](https://github.com/devswha/ovis/pull/3708) by @nocstah)
- Resolve Codex chats in panes where `herdr` has not yet set `pane.agent` (such as sessions
  resumed or handed off through a wrapper like `continues`) instead of returning 404
  `agent_not_found`, and fall back cleanly when Codex exits. Such a pane shows its chat once its own
  screen shows the conversation, and the terminal until then: the thread `herdr` reports for it is
  not taken on that report alone, since another such pane may have begun it.
  ([#3684](https://github.com/devswha/ovis/pull/3684) by @jimbb)
- The sidebar's finished mark clears when you open the chat after Claude Code compacted the
  conversation (`/compact`), instead of staying on that agent.
  ([#3690](https://github.com/devswha/ovis/pull/3690))
- A chat send is refused again over a pi draft with a quoted line and an arrow line, over a Qwen Code
  draft whose second line starts with `>`, and over a GJC draft wrapped onto more than one row.
  ([#3773](https://github.com/devswha/ovis/pull/3773))
- Claude Code: Send anyway is also withheld when a folded paste placeholder is wrapped inside a word,
  and the refusal now says the box holds a paste or image whose lines are not shown. Typed words that
  only look like the start of a placeholder (`[Image #1` with no closing bracket) keep Send anyway.
  ([#3773](https://github.com/devswha/ovis/pull/3773))
- A DeepSeek Harness (dsh-tui) turn that ends in a provider error (no balance, a rate limit) now shows
  dsh's own error under the message in Chat as a failed request, instead of a "Background result
  delivered" divider; a turn stopped by the user reads "Turn ended: aborted".
  ([#3742](https://github.com/devswha/ovis/pull/3742))
- The generic "Waiting for input" card now answers for agents that have no reader of their own
  (Copilot, Grok, Antigravity, Devin and others). Before, every press was refused with "The
  question on screen changed", and Copilot's animated logo and waiting timer changed the card
  every second.
  ([#3730](https://github.com/devswha/ovis/pull/3730))
- The agent's logo beside the header's title (below 769px, and from 769px over a split view or the
  setup guide) sits level with the header's buttons instead of about 2px above them, and from 769px
  the sidebar's buttons in the header share the header's centre line too.
  ([#3765](https://github.com/devswha/ovis/pull/3765) by @nocstah)
- On the herdr-core runtime, an OpenCode pane whose session rests through a restart or update of
  Ovis shows its conversation again instead of "Conversation unavailable": Ovis keeps the sessions a
  pane reported in its `ovis.opencode` terminal label and reads them back when it starts. A session
  already resting when this version first starts has no label yet; it is shown again once it works.
  ([#3677](https://github.com/devswha/ovis/pull/3677) by @cristianmiranda)
- Opening the agent inbox no longer loses your place: on a desktop it opens on the chat you were
  reading, with its unsent draft, and the list keeps its filter, search and scroll, also after a
  reload. A terminal, a split or a terminal peek on screen opens the list, as before, and is left
  as it was. The chat you open there is the one the classic view shows when you go back.
  ([#3846](https://github.com/devswha/ovis/pull/3846))
- The iOS app keeps its opening screen, with a progress bar, until a PC's page is usable over a
  slow link, instead of a blank page and a spinner for minutes; it says "Slow connection" with Try
  again, and a timeout to a public server no longer blames the PC.
  ([#3851](https://github.com/devswha/ovis/pull/3851))
- A chat message is no longer pasted onto text already typed in Letta Code's, maki's, Kimi Code's,
  Gemini CLI's or Kilo's own input box: the send is refused and the message stays in the composer.
  Text typed in the moment between that check and the paste can still be joined to the message. Their
  placeholders, a slash command Kimi Code or Gemini CLI draws as a command, and typed text drawn in a
  theme colour that was not recorded still send as before.
  ([#3775](https://github.com/devswha/ovis/pull/3775))
- Claude Code: Send anyway is also withheld over a paste Claude cut short into a
  `[...Truncated text #N +M lines...]` placeholder.
  ([#3775](https://github.com/devswha/ovis/pull/3775))
- An omp Ask question shows its card in Chat when omp uses the Nerd Font symbol preset, instead of
  only in the terminal.
  ([#3705](https://github.com/devswha/ovis/pull/3705))
- An omp suggestion in the `pi` composer that starts with `| ` is offered whole, instead of without
  its first characters.
  ([#3697](https://github.com/devswha/ovis/pull/3697))
- A model mention typed into omp's composer is no longer offered back as a suggestion on a 256-color
  terminal in the themes whose model color is another theme's dim.
  ([#3697](https://github.com/devswha/ovis/pull/3697))
- On a phone, Back closes the workspace list, the New workspace dialog opened from it, the usage
  sign-in and account dialogs and the Add PC dialog, where it left the app, or went to the pane
  before, with them still open. The terminal's find bar, a list inside a dialog (the agents, a
  folder, a branch) and a file's More menu close by themselves, and with two things open Back
  closes the one on top only.
  ([#3761](https://github.com/devswha/ovis/pull/3761))
- With a phone on its side, or on a tablet, Back closes an open menu or dialog as it does upright.
  ([#3761](https://github.com/devswha/ovis/pull/3761))
- On a phone, closing what was opened over the Files dialog (a confirmation, the command palette)
  no longer closes Files with it, and after Back closes a file opened from Files, the next Back
  closes Files instead of leaving the app with it open.
  ([#3761](https://github.com/devswha/ovis/pull/3761))
- On a phone, with a device's request to join in front, Back no longer moves what is under it: the
  pane stays, and a file, Settings or a web page under the request stays open.
  ([#3786](https://github.com/devswha/ovis/pull/3786))
- On a phone, Back closes Settings opened over a terminal peek and then the peek. The second Back
  went to the pane before, or left the app, and from a page of Settings it closed Settings and the
  peek together.
  ([#3786](https://github.com/devswha/ovis/pull/3786))
- An OpenCode chat paused with Ctrl+Z stays open when its shell runs many other processes, when
  herdr names OpenCode's process without an ID, and when its pane was checked several times at once.
  ([#3693](https://github.com/devswha/ovis/pull/3693))
- A failed SSH tunnel to a PC shows ssh's own error first, without the lines ssh adds in verbose
  mode.
  ([#3693](https://github.com/devswha/ovis/pull/3693))
- A file opened from another PC now opens with this server's own protections, as one of this PC
  does.
  ([#3877](https://github.com/devswha/ovis/pull/3877))
- A PC reached through the relay no longer resends its whole roster every few seconds when nothing
  changed: a roster identical to the event just sent is skipped, so on a slow connection the chat or
  terminal being opened is no longer stuck behind repeated copies of the agent list.
  ([#3726](https://github.com/devswha/ovis/pull/3726))
- Settings → Devices and PCs → Access no longer breaks its values one letter to a line on a phone ("Set",
  "Closed", "Loopback", "Through Tailscale"). A value keeps its own width up to almost half the row, and the
  description beside it wraps instead.
  ([#3821](https://github.com/devswha/ovis/pull/3821))
- Settings no longer says the theme and quick replies are this device's own: every device that opens
  the same Ovis shares them.
  ([#3758](https://github.com/devswha/ovis/pull/3758))
- Settings on a phone no longer draws a second outline around the chosen option of every segmented control
  (Open files, Web links, Microphone button, Density, Tabs on a phone, Sidebar rows and the rest). Since 0.5.2
  the option's finger-sized touch area wore the edge meant for the pill drawn inside it.
  ([#3821](https://github.com/devswha/ovis/pull/3821))
- The four choices of Settings → Appearance → Agents order no longer lie over each other on a phone. Where a
  choice's name does not fit its share of the line, a control's choices now go two to a row, and one to a row
  where a name does not fit half the line, in every language and at any interface text size; a name is never
  cut or shrunk.
  ([#3821](https://github.com/devswha/ovis/pull/3821))
- A setting's sentence no longer lies over a control outside the rows, as a page's Back, a fold's
  More settings toggle or the button in a row's condition (Alerts' "Turn alerts on again"): the
  sentence is cut out over it as over another row's control, so a click there reaches it.
  ([#3844](https://github.com/devswha/ovis/pull/3844))
- A size stepper in Settings (font sizes, wheel scroll speed) keeps the keyboard's focus on its - or +
  button when a press reaches the smallest or largest size: the button says it goes no further
  instead of being disabled, which dropped the focus out of Settings to the page.
  ([#3828](https://github.com/devswha/ovis/pull/3828) by @nocstah)
- On a phone, tapping outside a menu sheet (More, the inbox's filter) now only closes the sheet; it
  no longer also opens the agent or presses what was under your finger.
  ([#3831](https://github.com/devswha/ovis/pull/3831))
- On a wide screen, a sidebar list's scrollbar can be dragged with the mouse again: the sidebar's resize
  strip no longer covers it, and the strip beside it still resizes the sidebar.
  ([#3822](https://github.com/devswha/ovis/pull/3822))
- On a device that may only watch, a question or permission card's answers are shown as unavailable,
  with "This device can only watch." on the card, and pressing them sends nothing.
  ([#3822](https://github.com/devswha/ovis/pull/3822))
- In a split tab, a tap or click on the edge of a pane's ⋯, Zoom or Close button next to a split line
  reaches the button instead of grabbing the split handle.
  ([#3704](https://github.com/devswha/ovis/pull/3704))
- The generic "Waiting for input" card now takes your answer for Hermes, Muse, maki, kimi and
  dsh-tui too. Their timers and spinners changed the card every second, so a tap was refused with
  "The question on screen changed".
  ([#3748](https://github.com/devswha/ovis/pull/3748))
- The chat's Stop now stops Grok, Devin, Kilo and maki. Grok cancels on Ctrl+C, which Stop now
  sends while Grok shows a turn to cancel. Devin, Kilo and maki take Escape twice. One Escape did
  nothing there, or moved Devin's running command to a background shell.
  ([#3747](https://github.com/devswha/ovis/pull/3747))
- On a touch screen with the Suggestion chip on, a tap on the agent's grey suggestion in the empty
  message box now only focuses the box to type your own reply. Only the chip above the box takes
  the suggestion.
  ([#3834](https://github.com/devswha/ovis/pull/3834))
- A recorded limit no longer passes for a current one while the server cannot be reached: the page
  adds the time gone by since the server's last answer to the record's age, without comparing its
  clock with the server's, so it dims and says it may have changed after 15 minutes, and the
  composer stops showing it.
  ([#3782](https://github.com/devswha/ovis/pull/3782))
- A tool's record is found where `PI_CONFIG_DIR` (Oh My Pi) or `GJC_CONFIG_DIR` (Gajae Code) gives its
  folder another name than `.omp` or `.gjc`.
  ([#3782](https://github.com/devswha/ovis/pull/3782))
- In Settings → Agents on a phone, an account's line breaks between its facts instead of inside one
  (`Session 69%` / `left`).
  ([#3754](https://github.com/devswha/ovis/pull/3754))

### Maintenance
- The app marks the history entry a page loads on, and one left without a state when the page is
  hidden, so a restored tab is told from a fresh navigation; only the inbox mode's phone start
  reads the mark.
  ([#3824](https://github.com/devswha/ovis/pull/3824))
- The roster's loader keeps the state of its event stream (lost, back), which the inbox mode's
  list says; a drop or a reopen draws the app again, and Connected for two seconds after.
  ([#3824](https://github.com/devswha/ovis/pull/3824))
- Tests now cover the generic card's check right before its key: a question that changes after the
  answer's first read, and an answer given up during that check, send nothing. A stale OpenCode
  read no longer starts that check's extra screen read.
  ([#3745](https://github.com/devswha/ovis/pull/3745))

## [0.5.3] - 2026-11-12

These notes are long: Settings in an install of 0.5.2 or earlier shows only their start. Read
them all in [CHANGELOG.md](https://github.com/devswha/ovis/blob/main/CHANGELOG.md#053---2026-11-12).

### Added
- **Delete account**: in the phone apps and app.ovis.sh (Devices → Account) and in the desktop app
  (Settings → Devices and PCs → Account), **Delete account** erases your
  Ovis account and everything the account service keeps for it, at once and for good. The button
  asks once and says what goes and what stays first: devices stay paired with your PCs until you
  revoke them there, and a subscription that still renews has to be cancelled before the account
  can go. A PC's page opened in a browser says where to delete instead.
  ([#3635](https://github.com/devswha/ovis/pull/3635))
- The chat's message box offers the prompt GJC or omp suggests next (GJC's `promptSuggestions`,
  omp's `composer.predictions`) as grey text, as it does for Claude Code: Tab, or the Suggestion
  chip on a touch screen, puts it into the box. A suggestion the agent cut short at its input box's
  edge is not offered.
  ([#3540](https://github.com/devswha/ovis/pull/3540) by @najy97)
- The installer puts an `ovis` command in `~/.local/bin` (Linux and macOS): `ovis add` adds the PC to
  your Ovis account from its terminal, `ovis pair` shows a pairing code and `ovis status` says whether
  the app runs. It finds the installed Ovis each time it runs, so updates need no new command, and
  on a plugin first installed before `ovis add` existed it runs the release that Settings → Updates
  installed for that plugin and port, found with the plugin's own `env` and `.env` settings. An `ovis`
  of your own in `~/.local/bin` is never replaced, and none is written where it would take the name of
  another `ovis` on your PATH; one that comes first there keeps the name until `~/.local/bin` is put
  before it.
  ([#3542](https://github.com/devswha/ovis/pull/3542))
- `curl -fsSL https://ovis.sh/install.sh | sh -s -- --add` (or `OVIS_ADD=1`) ends the install by adding
  the PC to your account at the terminal; without a terminal to answer at, or while the app is not
  running yet, the installer prints the command to run. Its last lines now name `ovis add`, and say to set `OVIS_TOKEN` first on a PC other
  people log in to.
  ([#3542](https://github.com/devswha/ovis/pull/3542))
- A PC whose relay pass allows no new device sessions (account limits) now tells the relay of a new
  device that pairs with it, so the relay closes that device `4403` while passes are enforced: no
  device is made, the pairing code is not spent, and no failed pairing is counted. Devices the PC
  already knows sign in as before, one of them that pairs again with the key it saved is not
  refused, and a client that has not paired learns nothing of the limit. The relay's `sync` now
  also says its pass mode (`relay_pass.mode`), and `GET /api/relay` says whether the relay enforces
  passes now (`pass.enforced`).
  ([#3516](https://github.com/devswha/ovis/pull/3516))
- The PC shows "This account has reached its relay data limit for new connections" whenever it
  refuses new devices, also on a relay that enforces passes without naming a date.
  ([#3516](https://github.com/devswha/ovis/pull/3516))
- Add a connection → Ovis relay lists your account's other PCs, as the SSH tab lists its PCs: Connect
  opens one already in this app, and Add pairs this PC with another through the relay once a device of
  your account approves it by picking the digits this PC shows. That PC adds this one as a plain paired
  device, not an account member, and nothing is signed for the account. An older or offline PC says so.
  ([#3642](https://github.com/devswha/ovis/pull/3642))
- Settings → Devices and PCs → Add a connection → Ovis relay now has "Add with a QR code" on a PC
  that is in no account, whether or not the page is signed in: press Show the QR code and scan it
  with a device that is signed in to your Ovis account, and the PC joins that account with no
  number to type and no approval on the PC. The code is made only on that press, is shown as a QR
  code alone with no code to type, and is ended when the dialog closes, another tab opens, the
  page is reloaded or closed, the page was hidden for a minute, or after 30 minutes. The dialog
  then says which account the PC joined, whether it is the one this browser is signed in to, and
  which device of that account added it, with "Not me: revoke every device", which comes first
  unless the account is this browser's own; any other device that paired meanwhile is named and
  asked about, with "Not me: remove it" first, and the notice cannot be closed while one is
  unanswered. A notice that was not answered comes back the next time Devices and PCs is opened.
  ([#3551](https://github.com/devswha/ovis/pull/3551))
- A PC that is already in an account shows no QR code there and makes no code for one: the tab
  says which account the PC is in and to sign in to that account on the device and open the PC
  there (a device the PC does not know yet is approved once, by picking its number on a device
  that is already a member of the PC). A QR code that is up when the PC joins an account is taken
  back and leaves the screen.
  ([#3551](https://github.com/devswha/ovis/pull/3551))
- Settings → Devices and PCs on a PC's own page says where a browser opens the account's other PCs
  (one link to app.ovis.sh under them), and a PC the account has not heard from for two days has
  Remove from list, behind a confirm that says it revokes nothing and that the PC is listed again
  if it is used again. An account with no PC says so, and that each way of signing in is a separate
  Ovis account until they are linked.
  ([#3546](https://github.com/devswha/ovis/pull/3546))
- Settings → Appearance → Theme file imports a theme from a file of colors: a Base16 scheme as its
  projects publish it (YAML or JSON), or one JSON file with a dark and a light side. Only colors
  are read from a file, never code or CSS. Ovis derives every color it draws from the sixteen and
  holds them to the contrast floors of its own themes, so text stays readable and a selected row
  stays visible whatever the file says. An imported theme is a card beside the built-in ones, is
  shared with the other devices of the PC, and is drawn from the first frame. Importing a file
  again replaces the held theme of the same name and sides, so an edited file does not pile up
  copies. Dark or light is told by the colors the file writes, not by what it calls them, and a
  JSON file that does not parse is said to be invalid JSON. [docs/themes.md](docs/themes.md)
  describes the file.
  ([#3547](https://github.com/devswha/ovis/pull/3547))

### Changed
- Signing in on a PC with **Sign in and add this PC** (Settings → Devices and PCs → Account, the
  first-run welcome) now adds that PC to the account in the same step: it lists itself and waits
  for one of your devices to add it, with no second "Add this PC to my account" press. Only a
  button that says it adds the PC does: a plain "Sign in", a provider's own button and the desktop
  app's sign-in add nothing and keep the "Add this PC to my account" button, as does a sign-in
  that was already there. With the relay off, one button, "Turn on the relay and add this PC",
  does both; the relay is never turned on without a press. The PC is listed only under the
  account that just signed in; a listing that gets no answer within a minute, or whose screen is
  closed, is dropped, its pairing window is closed, and the button comes back.
  ([#3584](https://github.com/devswha/ovis/pull/3584))
- Stop waiting on the add-this-PC screen now closes the PC's pairing window at once instead of
  letting it run out. The PC has one pairing window, so this also ends a phone pairing in
  progress through "Copy a link without a code".
  ([#3584](https://github.com/devswha/ovis/pull/3584))
- A device that only watches a PC is no longer shown the "Add this PC to my account" button, which
  it could not use.
  ([#3584](https://github.com/devswha/ovis/pull/3584))
- An agent's row in the sidebar no longer spends its title on the agent's name: one whose title was
  only "Claude Code" (or another agent's name) is titled by its workspace instead, and the line does
  not repeat the name beside the agent's mark. A label you gave the pane is kept as it is, the
  tooltip still says the agent's own title, and a screen reader still hears which agent it is.
  With Group agents by state, Within a state: Name orders the rows by the title each one shows.
  ([#3525](https://github.com/devswha/ovis/pull/3525))
- `ovis add --approve` (also `login` and `link`) and `pair --approve` no longer ask y/N about a
  device that wants in. The question shows the device's six digits and asks for them: typing all six
  (with or without the space) or the last three approves that request, and Enter by itself declines
  it. An answer so names the request it is for: a line begun for another request, or typed ahead,
  approves nothing.
  ([#3581](https://github.com/devswha/ovis/pull/3581))
- `bun scripts/plugin.ts add` and `login` now run `link`, the terminal command that signs a PC with
  no screen in and adds it to your account. While it waits it reopens its approval window every 30
  seconds and waits for an Ovis server that restarts instead of ending the sign-in, so a restart no
  longer leaves the window closed for up to nine minutes. It stops by itself after 30 minutes, also
  with a request left unanswered, and asks again about a request whose answer did not reach the
  server.
  ([#3539](https://github.com/devswha/ovis/pull/3539))
- `ovis add` (also `login` and `link`) now ends in one QR code: after the sign-in, scan it with a
  device that is signed in to the same Ovis account (or type its code at app.ovis.sh) and the PC
  joins the account, with no Add to press, no digits to compare and nothing to answer in the
  terminal. The code is a key to the PC, so it is drawn only on a terminal (`--print` writes it
  anyway), on the terminal's other screen, which the command leaves when a device paired, when
  the run stops and on Ctrl+C (a terminal without such a screen, or a recording of the session,
  keeps the drawing of a code that no longer works). It is taken back when the run ends, however
  it does short of the process being killed, and comes three codes at most (about 30 minutes).
  The command then says which account the PC joined and which of that account's devices added
  it. A device that got in with the code without being in that account is asked about, and only
  the word keep keeps it: anything else, no answer, Ctrl+C, the terminal closing or an error
  removes it (a line that comes within a second and a half of the question, and the first line
  after the question changed, answer nothing and it is asked again). When the PC ended in another
  account than the one that signed in, every device that came since the code was shown is removed
  without a question, and the command fails. When the PC's devices cannot be read as the run
  ends, the command says that one may still be paired and where to revoke it. `ovis add
  --approve` keeps the earlier way: the adding device's request is approved in the terminal by
  typing its six digits.
  ([#3586](https://github.com/devswha/ovis/pull/3586))
- The desktop app now tells you when an update is ready instead of waiting for you to open the
  tray menu: one system notification per version ("Ovis X.Y.Z is ready"), whose click opens the
  window, and a line in the window with the same Restart to Update as the tray. The line can be
  closed for that version, and the connection screen shows it too, so an app whose server cannot
  start still offers its update.
  ([#3549](https://github.com/devswha/ovis/pull/3549))
- The desktop app checks for an update every hour instead of every 6 hours, and no longer
  downloads again a version it already holds.
  ([#3549](https://github.com/devswha/ovis/pull/3549))
- The move to herdr-core says before it starts that each pane opens a new shell from your login
  profile, so variables set by hand in a pane stay behind.
  ([#3652](https://github.com/devswha/ovis/pull/3652))
- An HTML file opened in the file viewer is drawn without its scripts until you press **Run
  scripts** above it; its HTML and CSS still show. A page's script could reach other hosts over
  WebRTC and take the keyboard from the app, so it now runs only when you ask. Beside the pane, a
  page whose script takes the keyboard anyway has its scripts turned off again.
  ([#3607](https://github.com/devswha/ovis/pull/3607))
- A split pane's header ends with Close pane in its top-right corner, Zoom pane just left of it.
  It closes as the pane menu's Close pane does, asking first for a working or blocked agent or
  the workspace's last pane.
  ([#3641](https://github.com/devswha/ovis/pull/3641))
- The selected PC's CPU, memory and fullest disk now show in the status bar by default. Turn them
  off for a device in Settings → Devices and PCs → More settings → PC load in the status bar.
  ([#3532](https://github.com/devswha/ovis/pull/3532))
- On a phone the header is calmer: it no longer counts the running and finished sessions beside More
  (the workspace list still shows each one, and More keeps its dot for a session waiting for you), and
  Chat / Terminal is one button that switches to the other view instead of a two-option switch.
  ([#3674](https://github.com/devswha/ovis/pull/3674))
- A message the PC held for a reason of its own (a lost connection, a turn that never started, a
  send it refused) keeps **Send now** only while the PC can still confirm that nothing was typed:
  on its own live connection, or once the same browser reconnects, reloads or shows it in another
  tab within ten minutes of losing the connection. Past those ten minutes, after this server or
  the PC's server restarts or updates, and on a remote PC that runs an older version, it now shows
  "Not confirmed. Check the terminal before sending again." with Copy and Discard, where it used
  to keep Send now. A message you held yourself (Alt+Enter, or any follow-up with automatic
  sending off) is not affected: it stays held until its Send now.
  ([#3173](https://github.com/devswha/ovis/pull/3173))
- Settings → Devices and PCs shows the Account group at the top of the page instead of inside More
  settings, so the sign-in the relay depends on is in view.
  ([#3546](https://github.com/devswha/ovis/pull/3546))
- Terminal mode no longer draws an accent outline around the terminal while it has the keyboard
  focus, as before 0.5.2; the current pane's title still marks where keys go.
  ([#3664](https://github.com/devswha/ovis/pull/3664))

### Fixed
- A PC waiting to be added to your account keeps its pairing window open: it reopens every 30
  seconds and when you return to the tab, so an Ovis restart no longer refuses the other device
  for up to nine minutes. The screen resumes waiting after a reload, says "This PC is in your
  account" by itself once a device added it (and that your other devices can open it only once
  that device has let them in), stops after 30 minutes with a Keep waiting button, and names any
  signed-in device (not only a phone) and the six digits it will show.
  ([#3544](https://github.com/devswha/ovis/pull/3544))
- A device you just approved on one PC no longer waits up to five minutes for your account's other
  PCs: a PC now reads its account mailbox when a sign-in fails, at most once a minute, and lets the
  device in when its approval is there. A device that asks before its approval arrived may still be
  told to try again for up to a minute.
  ([#3537](https://github.com/devswha/ovis/pull/3537))
- An agy or grok pane waiting on a background task or timer no longer reads DONE and alerts, then
  reads BG again, when one lookup of its session fails: the wait is dropped only when the next
  lookup, ten seconds later, fails too. A pane whose session cannot be found is no longer looked up
  on every refresh: only every ten seconds, and when its status changes.
  ([#3572](https://github.com/devswha/ovis/pull/3572))
- An Antigravity pane no longer counts another process's background tasks, or shows the greeting
  of a new conversation, when its agent exits and that process number is reused while Ovis looks
  its conversation up: the pane's process is asked of herdr a second time before its locks are
  read, and the answer stands only when it is still the same process once they are.
  ([#3573](https://github.com/devswha/ovis/pull/3573))
- An Agy reply that a background task, timer or subagent wakes after it finished is a turn of its
  own, with its own times, instead of joining the reply before it.
  ([#3472](https://github.com/devswha/ovis/pull/3472) by @jimbb)
- In the Android app, a link to another server on the PC's own host (a dev server on another
  port, such as `https://pc.example.ts.net:7231`) now opens in the phone's browser instead of
  replacing Ovis inside the app, where there was no way back.
  ([#3626](https://github.com/devswha/ovis/pull/3626) by @mdobro)
- Opening a tool's row, or pressing "Show all" on a long output, at the end of a chat no longer
  scrolls you past what you opened now and then. It happened when the click came within a tenth of
  a second of the chat moving to its end (Jump to latest, or an answer still being written): the
  list was still keeping the end in view, so the lines you had just opened were scrolled past to
  the new end.
  ([#3622](https://github.com/devswha/ovis/pull/3622))
- Going to the end of a long chat (dragging the scrollbar there, or End) no longer jumps back now and
  then to where you were reading. It happened when a row was still being measured in that moment,
  such as a long output you had just unfolded drawing its lines: the chat's list moved the view back
  to where it had last seen it.
  ([#3650](https://github.com/devswha/ovis/pull/3650))
- Claude chat: a background subagent's report shows in its "Background task ended" card again,
  rendered as Markdown. Claude Code now sends it back as a separate message, which the chat showed
  as raw text while the card only said where the report went.
  ([#3660](https://github.com/devswha/ovis/pull/3660))
- `ovis add --approve` (also `login` and `link`) no longer takes a line typed ahead as the answer to
  a device that asks to join: only a line typed after a request's question and its six digits showed
  answers it. A line typed during the sign-in, while nothing was asked, twice at one question, or
  within a second and a half of a question showing (a key pressed twice) is dropped with a line
  saying so. So is the first line that comes after a request left the screen unanswered, whenever it
  comes: the terminal may still hold what was typed for that request, and the question is asked
  again.
  ([#3581](https://github.com/devswha/ovis/pull/3581))
- `ovis add --approve` run without a terminal (`yes | ovis add --approve`, a pipe, a file, `ssh`
  without `-t`) approves nothing, whenever its lines come: it says so, names the way out and declines every request. It
  also says so when the terminal's input ends (Ctrl+D), and stops at once when reading the
  terminal fails.
  ([#3581](https://github.com/devswha/ovis/pull/3581))
- `ovis add` opens its last approval window and lists the PC anew in time when the PC's server
  answers slowly near the end of the run, and puts the PC back in the account's list while the
  account's other devices are still being brought in.
  ([#3581](https://github.com/devswha/ovis/pull/3581))
- `link` no longer reports "This PC is in your account" before that is true: it waits until the
  account's other devices are brought in, names the account, and fails with what to do when the PC
  ended in another account than the one that signed in. Run again while those devices are still
  coming in, it waits for them rather than reporting the PC as done.
  ([#3539](https://github.com/devswha/ovis/pull/3539))
- A chat message is no longer typed into one of Codex's own screens: the `/model`, `/permissions`,
  `/review`, `/theme`, `/resume` and `/experimental` lists, `/rename`'s field, the `/statusline`
  and `/keymap` editors, the agents view, the `/diff` pager, Find and the search through earlier
  prompts. herdr reports Codex at rest while one is open, so the message was pasted into it and its
  Enter took the row under the cursor: it could change the permission mode, trust a folder, or
  save a model for every new session. The message now stays in the box until the screen is closed
  in the terminal, and a queued one is held with that reason until you send it.
  ([#3103](https://github.com/devswha/ovis/pull/3103), reported by @nocstah)
  ([#3612](https://github.com/devswha/ovis/pull/3612))
- Codex at Ultra reasoning effort marks its composer `»`: a new pane's chat now opens empty instead
  of "Conversation unavailable", its first answer shows, and the notice that a command's screen is
  still open in the terminal works there. ([#3103](https://github.com/devswha/ovis/pull/3103),
  reported by @nocstah)
  ([#3612](https://github.com/devswha/ovis/pull/3612))
- A Codex pane herdr reports no thread for no longer stays on "Conversation unavailable" in three
  cases: its last answer is longer than the screen or holds a code block, its last answer is a
  short word such as "ok", or a second Codex has just started in its folder and was asked nothing
  yet. Chat shows the conversation while that finished turn is on screen, and the terminal again
  while the pane works on its next turn. It still shows the terminal whenever the screen could be
  another conversation's: a prompt or a tool's output that quotes one, two conversations that
  ended on the same text or were asked the same prompt, or, for a long answer, another Codex
  conversation with a turn under way. All three cases need the list of conversations Codex has
  loaded, which cannot be read on Windows: there they stay on the terminal.
  ([#3558](https://github.com/devswha/ovis/pull/3558),
  [#3559](https://github.com/devswha/ovis/pull/3559),
  [#3560](https://github.com/devswha/ovis/pull/3560) by @vibewriter-hand)
  ([#3582](https://github.com/devswha/ovis/pull/3582))
- A Codex visualization reference in a chat answer is drawn as a card with the file's name and
  **Open preview**, which opens the file in the file viewer, instead of raw reference text.
  ([#3450](https://github.com/devswha/ovis/pull/3450) by @cheol-95)
- The desktop app on the beta update channel is offered beta builds on Linux and Mac. Each commit
  on main whose checks passed was built for it, but the builds were never uploaded, so the app
  found no beta feed and stayed on the release it had.
  ([#3554](https://github.com/devswha/ovis/pull/3554))
- Restart to Update in the desktop app no longer leaves Ovis with its server stopped and nothing
  installed. A downloaded update whose file is gone (a newer download that failed removed it) is
  no longer offered and is downloaded again at the next check; on a Mac the update is offered
  only once the system's updater holds it; an AppImage in a folder it cannot write does not
  offer updates it could not install; and an install that fails at once starts Ovis again.
  ([#3549](https://github.com/devswha/ovis/pull/3549))
- A file docked beside the pane takes clicks on Preview, Source and Page over 24px of height
  instead of the 18px they are drawn at, so a mouse no longer has to aim at the thin label.
  ([#3527](https://github.com/devswha/ovis/pull/3527))
- A focused text field or select no longer draws two accent lines, one inside the other: it shows
  the focus ring alone and its border keeps its resting colour. This is what a dialog's first field
  looked like as it opened (Add PC's SSH field, the palette's search), and it covers the terminal's
  input line, a reply comment's field, the prompt card's custom answer and the welcome's two
  choices too. A rename field in the sidebar draws its ring inside the field, where the list no
  longer cuts its top edge.
  ([#3556](https://github.com/devswha/ovis/pull/3556))
- On a phone, text fields and selects (the sidebar filter, Settings' choices) follow the interface font
  size like the labels beside them instead of staying at 16px. On an iPhone or iPad a field that is
  pressed or takes the focus grows to at least 16px and keeps it while it has the focus, so Safari does
  not zoom the page into it.
  ([#3339](https://github.com/devswha/ovis/pull/3339) by @Noobear)
  ([#3583](https://github.com/devswha/ovis/pull/3583))
- A grok pane keeps its background-task count, and the hold of a turn that ended on a task, when
  herdr names no session for it for a moment: the pane was looked up as another session, not
  found, and read as holding nothing for about ten seconds.
  ([#3598](https://github.com/devswha/ovis/pull/3598))
- A grok session herdr has just named is looked up at once: it waited up to ten seconds when a
  lookup of the pane's session before it, or of the pane before herdr named any session, had failed.
  ([#3598](https://github.com/devswha/ovis/pull/3598))
- With herdr-core, a workspace's menu offers New worktree and Open worktree… on a PC whose git is
  older than 2.36, such as Ubuntu 22.04's git 2.34: listing the repository's checkouts failed
  there, so neither was offered
  ([#3478](https://github.com/devswha/ovis/issues/3478), reported by @datacas).
  ([#3571](https://github.com/devswha/ovis/pull/3571))
- On herdr-core, terminals Ovis opens (the move from herdr's included) start in your login shell's
  environment, in colour, whatever process started the core: a core a coding agent's shell or a
  service started no longer turns colour off in every pane (Claude Code drew without highlights)
  or leaves out the sign-in tokens your profile exports. Your profile's PATH comes first, followed
  by the core's own folders. Ovis reads that environment once when it starts, so a token your
  profile changes reaches new panes after Ovis restarts; what the core itself carries is checked
  for each new terminal, so a restarted core is followed. Where the core carries a `NO_COLOR` your
  login profile does not set (from whatever started it, environment.d or `launchctl setenv`
  included), it is set empty in these panes, which turns colour back on for most tools; tools that
  only check whether `NO_COLOR` exists (consola, used by Vite and Nuxt; colorette; kleur) stay
  without colour there until herdr-core lets a variable be removed. Set it in the profile to keep
  it. A server whose core already runs no longer waits for the login shell when it starts.
  ([#3652](https://github.com/devswha/ovis/pull/3652))
- Back and Forward go to the pane of the entry they land on when the app was about to draw a change
  at that moment (a pane's status arriving, the New workspace dialog writing its fields to the
  address). Before, the press could do nothing, and the entry it landed on was overwritten with the
  place just left. Forward off a file that a tab switch had left under it (Reopen files on return)
  and a jump back from Settings past the pane it opened over (the browser's Back menu) failed that
  way every time.
  ([#3614](https://github.com/devswha/ovis/pull/3614))
- On Windows, `scripts/plugin.ps1` passes a command's flags on (`plugin.ps1 link --code`) instead of
  dropping them.
  ([#3542](https://github.com/devswha/ovis/pull/3542))
- An iPad home-screen app typed into with a hardware keyboard (iPadOS 26) no longer flashes on every key:
  a visual viewport that shrinks for a single frame is not taken for an on-screen keyboard.
  ([#3341](https://github.com/devswha/ovis/pull/3341) by @Noobear)
  ([#3583](https://github.com/devswha/ovis/pull/3583))
- An iPad home-screen app in landscape no longer slides the whole screen up and back when a field takes
  the focus: the shell fits the area below the status bar, also at Safari's page zoom.
  ([#3340](https://github.com/devswha/ovis/pull/3340) by @Noobear)
  ([#3583](https://github.com/devswha/ovis/pull/3583))
- On an iPad running iPadOS 26 or later, a home-screen app in a window no longer has the header's first
  button under the window's close, minimize and full-screen controls; the header leaves their room,
  also at Safari's page zoom. A full-screen app keeps the header as it was.
  ([#3338](https://github.com/devswha/ovis/pull/3338) by @Noobear)
  ([#3583](https://github.com/devswha/ovis/pull/3583))
- Tapping a key on the key bar on Android no longer hides the soft keyboard while it is up.
  ([#3597](https://github.com/devswha/ovis/pull/3597) by @mdobro)
- Opening the whole output of a Letta Code tool call no longer stalls every other request and
  terminal while its transcript is searched: one very long line held the server for seconds. The
  search runs on a file thread, one transcript at a time, and reads a long line once instead of
  copying it again at every read. While no file thread is free the output answers "try again" (503)
  rather than "not found", and a pane that moved to another conversation meanwhile gets no output.
  ([#3575](https://github.com/devswha/ovis/pull/3575))
- Opening the whole output of a Letta Code tool call answers "try again" (503), not "not found",
  when the search of its transcript ran out of time before the end, where the call may still be.
  And a pane seen on another conversation while the request made its last check gets no output.
  ([#3598](https://github.com/devswha/ovis/pull/3598))
- A Mac's PC load in the status bar includes memory: memory in use is read from `vm_stat` as
  Activity Monitor's Memory Used (App Memory, wired and compressed), so the file cache is not counted.
  ([#3281](https://github.com/devswha/ovis/pull/3281) by @vibewriter-hand)
- A phone's tab list and the pane pickers fill the open tab's and the selected pane's row, as the
  sidebar fills the selected workspace and agent, and keep its name in bold.
  ([#3289](https://github.com/devswha/ovis/pull/3289) by @hrudek)
- New folder requests the mobile keyboard's Done action instead of advancing to the workspace label,
  so the existing Enter action can create the folder without an extra control.
  ([#3678](https://github.com/devswha/ovis/pull/3678) by @hongho55)
- Opening the whole output of an OmO tool call gives no output when the pane was seen on another
  session while the request made its last check: the session before's output was answered.
  ([#3598](https://github.com/devswha/ovis/pull/3598))
- A message the queue sends to an omp that is still starting (a new workspace's first message, a
  queued message, **Send now**) waits until omp takes input, as a message sent at once already did,
  for an omp that runs herdr's omp integration. Typed earlier, on a slow start, it stayed in omp's
  input box and never ran while its row said sent. Its row says **Waiting for omp to start…**
  meanwhile; a message sent from the chat in that time goes behind it, and once anything is typed in
  the terminal (also with its input line) the waiting messages, and the ones sent until omp has
  started, are held for you to send, rather than sent together with it.
  ([#3624](https://github.com/devswha/ovis/pull/3624))
- A new workspace's first message whose pane closed while it was being sent goes with that pane,
  instead of turning up, held, in the next pane that got its id.
  ([#3624](https://github.com/devswha/ovis/pull/3624))
- Stop waiting on Add this PC now also closes a pairing window that a listing given up for getting
  no answer opens late, a listing stopped on its way opens no window and reads nothing more, and a
  wait begun right after it asks for its window only once that close was answered, so a late close
  no longer shuts the new wait's window.
  ([#3609](https://github.com/devswha/ovis/pull/3609))
- A wait to add a PC that is taken up again (after a reload, or every time it reopens its window)
  first reads which PC answers, from a request that opens nothing: an address that now answers for
  another PC no longer gets a pairing window opened on it, and is no longer said to be the PC
  that was added.
  ([#3609](https://github.com/devswha/ovis/pull/3609))
- The PC's approval prompt is entered on the prompt itself by Shift+Tab too, not on its buttons, and
  a key cannot press Approve for a second after the focus came into the prompt. Its guards now count
  to when a key or a click was made, so one already on its way when the prompt arrived or moved
  approves nothing on a busy page.
  ([#3609](https://github.com/devswha/ovis/pull/3609))
- A pairing confirmed for one sign-in no longer adds the PC to another account when the hosted app
  reloads itself for a newer build before the PC opens and another sign-in is stored by then: the
  PC then opens with the key this device holds and joins no account. That holds over a second
  reload too (a reloaded page that is itself reloaded or closed while it connects), also for a
  pairing confirmed with a key of the device's own.
  ([#3609](https://github.com/devswha/ovis/pull/3609))
- A wait to add a PC whose address starts answering for another PC just as it reopens its window
  closes the window that request opened on the other PC, instead of leaving it open for up to ten
  minutes with no screen waiting.
  ([#3609](https://github.com/devswha/ovis/pull/3609))
- `install.sh --add` discards what was typed in the terminal while the installer worked before its
  add step starts, so a line typed ahead no longer answers a device's approval there; where it
  cannot be discarded, the installer prints the command to run instead. It starts the add step
  only on a release whose add tells a line typed ahead from an answer: on an older one (up to
  0.5.2, which asks y/N) it says to update first and prints the command.
  ([#3609](https://github.com/devswha/ovis/pull/3609))
- `ovis add --approve` (also `login` and `link`) and `pair --approve` ask about a device more
  carefully. A line that is neither the request's digits nor empty (a `y` out of habit, a mistyped
  digit) no longer declines the request for good: it answers nothing, one line says what approves
  and what declines, and the question is asked again; Enter by itself still declines. Three or six
  digits that are not the request's are said to be just that, with the hint that the request may be
  another device's and that Enter declines it. Full-width digits typed with an input method approve
  as the digits they are. A request whose last three digits another request shares (one asked about
  earlier in the run, or waiting now) asks for all six, and only all six approve it; one already
  asked about with three is asked about again with all six when such a request comes to wait beside
  it.
  ([#3609](https://github.com/devswha/ovis/pull/3609))
- `ovis add --approve` and `pair --approve` no longer take what was typed before a question as part
  of its answer: the terminal's input is discarded as a request's question first shows, and the
  first line after an answer that did not reach the PC's server answers nothing. Where the input
  cannot be discarded (Windows), the first line after each question answers nothing instead and the
  question is asked again. Digits typed before a question showed are discarded with the rest, so
  Enter pressed at it then declines: type them once the question shows.
  ([#3609](https://github.com/devswha/ovis/pull/3609))
- `pair --approve` asks as `ovis add` does: a second line sent right behind an answer no longer
  answers the next request, a line counts only a second and a half after its question showed,
  and input that is not a terminal (`printf '456\n' | ovis pair --approve`, `ssh` without `-t`)
  answers nothing: the command says so and fails, and declines no request, so each keeps
  waiting. It reads the waiting requests once more before it sends an approval typed as three
  digits, and asks for all six when another request that ends in them has come since. An answer
  the PC's server does not take is asked for again instead of ending the command with an error.
  ([#3609](https://github.com/devswha/ovis/pull/3609))
- The question `ovis add` asks about a device its QR code let in discards what was typed before
  it showed, and reads the word keep typed full-width as the same word.
  ([#3609](https://github.com/devswha/ovis/pull/3609))
- A pairing code that someone on the LAN started while nothing was paired no longer pairs a device
  after the first one is paired: it ends when the pairing gate closes.
  ([#3613](https://github.com/devswha/ovis/pull/3613))
- A connection that another machine on the LAN opened while nothing was paired no longer stays able
  to type into panes and read them once the first device is paired or the relay is turned on. It is
  closed when the pairing gate closes, as that machine's new requests already were refused.
  ([#3610](https://github.com/devswha/ovis/pull/3610))
- Ovis lets go of OpenCode's event stream within seconds of OpenCode leaving its last pane, even
  when herdr says nothing of it (seen on a busy host): herdr may change the pane's agent without an
  event, or keep calling it OpenCode with only the shell left in front. A pane that holds the stream
  is now read again each time its check is due, and the shell alone in front releases it. On Linux,
  the pane's own OpenCode stopped with Ctrl+Z keeps it, also when started through a launcher such as
  `npx`, so a message sent before is still followed after `fg`; another OpenCode stopped in the same
  shell does not. On macOS, a stopped OpenCode still releases it.
  ([#3645](https://github.com/devswha/ovis/pull/3645))
- On a 320 px phone in Japanese at the largest interface text size, the alerts notice's Dismiss
  button no longer ends up past the right edge of the screen: the button's label wraps onto two
  lines instead.
  ([#3531](https://github.com/devswha/ovis/pull/3531))
- A message queued for a Claude Code pane no longer goes into the turn a `/loop` wakeup or another
  scheduled task just resumed: for up to a minute after the wakeup it waits for that turn to end,
  whatever herdr reads the pane as meanwhile; after that minute the queue goes by herdr's reading
  of the pane again. When such a turn is interrupted before it finishes, the pane's queue can stay
  held for up to about a minute after the pane shows as idle; Send now still sends a waiting
  message at once. A wakeup that fires while a message is being typed, in the few tenths of a
  second between its paste and its Enter, leaves the text in Claude's input line, with the message
  marked as not confirmed, instead of sending it into that turn.
  ([#3574](https://github.com/devswha/ovis/pull/3574))
- A message queued for a Claude Code pane no longer goes into the turn Claude just began by itself
  because a background task ended (a subagent, a background command, a monitor or a workflow), once
  Claude has written that turn's prompt: for up to a minute after that it waits for the turn to end,
  whatever herdr reads the pane as meanwhile, as after a `/loop` wakeup. A message already waiting
  when the turn begins can still go into it if herdr reads the pane as idle before Claude writes
  that prompt, as before this change. When such a turn is interrupted, or ends in a session
  whose Claude Code writes no end-of-turn entry, the pane's queue can stay held for up to about a
  minute after the turn began though the pane shows as idle, and for as long as such turns keep
  beginning less than a minute apart; Send now still sends a waiting message at once. A turn that
  begins this way while a message is being typed, in the few tenths of a second between its paste
  and its Enter, leaves the text in Claude's input line, with the message marked as not confirmed,
  instead of sending it into that turn. That can happen to a message that waited behind a turn
  during which the task ended, as that turn's end both sends the message and begins the new turn.
  ([#3629](https://github.com/devswha/ovis/pull/3629))
- A queued follow-up held when the connection drops or reloads before anything is typed now
  recovers as **Held message — review and send** with **Send now** enabled once the browser
  reconnects, instead of staying stuck as "Not confirmed. Check the terminal before sending
  again."
  ([#3173](https://github.com/devswha/ovis/pull/3173) by @jimbb)
- A held message is typed once when herdr moves its pane while one tab's **Send now** is on its
  way: the other tab's copy under the pane's new ID is refused until that send ends, and then
  reads as sent.
  ([#3608](https://github.com/devswha/ovis/pull/3608))
- A held message that a **Send now** may have typed stays "not confirmed" in another tab for its
  whole ten minutes, also after its first connection's record is gone.
  ([#3608](https://github.com/devswha/ovis/pull/3608))
- A pane that takes the ID of one that ended is no longer offered the ended pane's held message
  with **Send now**.
  ([#3608](https://github.com/devswha/ovis/pull/3608))
- A held message's **Send now** in another tab ends with the PC's receipt also when this device's
  clock is set back.
  ([#3608](https://github.com/devswha/ovis/pull/3608))
- A PC waiting to be added to an account keeps its pairing window when its server restarts (an update),
  for the rest of the window's ten minutes, instead of refusing the device that then asks. The window
  closes on Revoke all, Reset relay identity and turning the relay off, and `POST /api/relay/link/close`
  closes it on request.
  ([#3535](https://github.com/devswha/ovis/pull/3535))
- The PC's prompt for a device that adds it to your account now says what to do: type the PC's
  number on that device, then press Approve. It used to ask you to compare digits the other device
  never shows. Every approval prompt on the PC also shows the seconds left, can be answered by
  keyboard while Settings is open (it takes the focus there, on the prompt and not on Approve, and
  never from a terminal or a field you are typing in; from a field in Settings, Tab reaches it
  after Settings' own controls), and is announced as devices waiting, not phones. Approve ignores
  a key or a click that comes right after its prompt arrived, moved up or was given the focus, and
  the second click of a double-click, so approving one device never approves the next by accident.
  ([#3570](https://github.com/devswha/ovis/pull/3570))
- A new phone or browser that the relay turns away because the PC's account is past its relay
  limit now says so, and that devices already added still connect, instead of showing a failed
  connection.
  ([#3520](https://github.com/devswha/ovis/pull/3520))
- A PC the Ovis relay already refused for its account now says so over the pane even when the
  browser's clock is before the date the relay announced, instead of only the sign-in reminder or
  nothing.
  ([#3579](https://github.com/devswha/ovis/pull/3579))
- A relay pass that follows another within a minute now reaches the relay: the PC sends it once the
  relay takes renewals again, instead of at once, when the relay dropped it and kept the older pass
  for half a day. A pass that arrived while the PC was still connecting is sent as soon as it has.
  ([#3516](https://github.com/devswha/ovis/pull/3516))
- Comments waiting on a pane's replies are no longer deleted when its herdr is replaced (a restart, a
  runtime switch): Recover unsent text offers them as the message they would have gone with, each
  quote followed by its comment.
  ([#3680](https://github.com/devswha/ovis/pull/3680))
- A Windows PC no longer reads a path on another host's network share for a link or an address that
  names one: a Markdown link (`[x](//host/share/a.md)`, also written with backslashes,
  percent-encoded or after `~/`), a tool call's file row, or an Ovis address with `?file=`, `?read=`
  or a new workspace's `cwd=`. Opening one asked that host for the file with your sign-in. A share
  one of your panes works in or your home folder is on, and WSL's own files (`\\wsl$\…`,
  `\\wsl.localhost\…`), open as before.
  ([#3621](https://github.com/devswha/ovis/pull/3621))
- A connection, a watch-only device included, can no longer make the PC run more than 64 of the
  processes that draw a watched pane: a watch names its pane by a pane's id, a pane has one such
  process at a time, and one connection watches at most 64 panes.
  ([#3621](https://github.com/devswha/ovis/pull/3621))
- A message of tens of thousands of line breaks followed by a letter no longer stalls the PC's
  server, and every terminal with it, while it is refused.
  ([#3621](https://github.com/devswha/ovis/pull/3621))
- Revoking a device now also ends a pairing code that device started or was handed, and the code
  to type bound to it. Before, on a PC in no account, a device could start a code, be revoked, and
  the code still paired another device for up to ten minutes.
  ([#3616](https://github.com/devswha/ovis/pull/3616))
- Searching a conversation that holds a very long line of `[` that never close (a pasted log,
  minified text) no longer stalls the server. Such a line was read in time that grew with the
  square of its length, 36 seconds for 200,000 characters, and every terminal and request waited
  until the search was done.
  ([#3565](https://github.com/devswha/ovis/pull/3565))
- A password asked by `git` over HTTPS (`Password for 'https://you@host':`), a key passphrase asked
  by `ssh-add` or `ssh-keygen` (`Enter passphrase for /home/you/.ssh/id_ed25519:`) and the password
  of an SSH host given as an IPv6 address are masked prompts now, as `sudo`'s and `ssh`'s already
  were: the **Password or PIN** field takes the input line's place, what is typed is kept out of
  drafts, and a queued or inserted message is no longer typed into the prompt. A key whose path has
  `y/n` or a colon in it (`/home/andy/notes/key`, `/keys/id:work`) is recognized too. With a PC not
  yet updated the field still answers the prompt: its text is typed into the terminal directly.
  ([#3566](https://github.com/devswha/ovis/pull/3566))
- More password requests are masked prompts: an interactive ssh sign-in (`(you@host) Password:`),
  `doas`, `sudo` in any language and sudo-rs, `passwd`, `mysql`, gpg's `Passphrase:` and openssl's
  `Enter PEM pass phrase:`.
  ([#3591](https://github.com/devswha/ovis/pull/3591))
- The **Password or PIN** field leaves once the program has read its answer, even while its prompt is
  still the last text on the screen (git signing in, `sudo` running a quiet command): a second Send
  there could wait in the terminal and reach the shell. With a PC not yet updated the field says that
  what you type goes to the terminal unchecked.
  ([#3591](https://github.com/devswha/ovis/pull/3591))
- Settings → Devices and PCs no longer says "Needs approval" for every other PC of your account: a
  PC's own Settings cannot tell that, so a listed PC now reads "In your account".
  ([#3524](https://github.com/devswha/ovis/pull/3524))
- Settings: a terminal or chat font size typed in full-width digits (`１６`, as a Japanese, Korean or
  Chinese keyboard can enter them) is taken as the number instead of being refused.
  ([#3530](https://github.com/devswha/ovis/pull/3530))
- When adding a PC to your account fails in the hosted app, the sheet now says what happened and
  what to do, with Try again: a new PC that is no longer waiting says to keep its Account screen
  open on it, and a join that nobody approved says to open that PC on a device that already uses
  it, or to pair with a QR or code. The join sheet says so before you ask, and a listed PC past
  its ten minutes reads "Join · a device of your account connected to it approves" instead of
  "Add window closed · an account member must approve".
  ([#3545](https://github.com/devswha/ovis/pull/3545))
- A signed-in dashboard with no PC now says how to add one: install Ovis on the PC (the macOS or
  Linux line and the Windows line each have a Copy button), sign in there with the same provider
  account, and choose Add this PC to my account. It also says that GitHub and Google are separate
  Ovis accounts until linked (an account signed in with Apple is told a PC signs in with GitHub or
  Google only), and Check again re-reads the account's PCs at once instead of waiting for the
  next refresh, also when a read was already under way. When the account's PCs could not be read,
  the steps are not shown under that notice.
  ([#3543](https://github.com/devswha/ovis/pull/3543))
- app.ovis.sh opens a PC as soon as it is paired, instead of stopping at a Ready screen with an
  Open PC button; that screen now appears only when adding the PC to your account failed, where
  it offers Try again. While you are signed in, the PC opens once this device has joined it
  under your account (a moment later, or after 15 seconds when the PC is slow to answer), so
  that step no longer disconnects a terminal you just opened. A PC paired with a QR or a code
  no longer says "Adding it to your account…" for a minute.
  ([#3555](https://github.com/devswha/ovis/pull/3555))
- When you are signed in and open a pairing link for a PC your account does not list, the
  question now reads "Add {name} to your account?", says that every device of your account will
  be able to open it, and shows the PC's ID.
  ([#3555](https://github.com/devswha/ovis/pull/3555))
- A pairing link's question is asked again when what it said stopped being true before you
  pressed its button (you signed in or out in another tab, signed in as another account, or the
  PC left your account), so a pairing never does more to your account than the screen said.
  The question waits for your sign-in and your account's list of PCs instead of guessing, for at
  most 8 seconds when either does not answer, and says "Checking your account…" meanwhile. Not
  now stops a pairing whose button was already pressed.
  ([#3555](https://github.com/devswha/ovis/pull/3555))
- A pairing whose question said this device gets a key of its own no longer adds the PC to an
  account you signed in to meanwhile when the page reloads for a newer version before the PC
  opens. Opening the PC later while signed in adds it to your account, as before.
  ([#3555](https://github.com/devswha/ovis/pull/3555))
- A split half showing a pane that herdr's own window moved to another workspace follows it to its
  new ID even when the roster shows the move before the server's notice of it, instead of closing.
  ([#3669](https://github.com/devswha/ovis/pull/3669))
- A PC added over SSH with "Use Default session" starts herdr's default session by itself after that
  PC restarts also when another herdr session is already running there. Before, it stopped and asked
  which session to use.
  ([#3576](https://github.com/devswha/ovis/pull/3576))
- A PC saved in herdr (`herdr machine`) for which "Use Default session" was chosen keeps that choice:
  the next refresh of herdr's saved machines, or a restart of this app, no longer ties it to the
  default session's socket again, which stopped it at "the herdr session chosen for this PC is no
  longer running" after that PC restarted.
  ([#3576](https://github.com/devswha/ovis/pull/3576))
- Adding a PC over SSH that runs its own Ovis on herdr-core asks which to use in two more cases, both
  on a PC where this app's bridge runtime is not installed yet: when that Ovis is an older one that
  does not list herdr sessions and the dialog names no session (herdr's default session there is
  offered beside it), and when herdr's socket there is only what a stopped herdr left. Before, the
  PC was set up as a herdr PC without asking, and in the second case a new herdr was started beside
  its Ovis.
  ([#3576](https://github.com/devswha/ovis/pull/3576))
- Adding a PC over SSH that runs both its own Ovis and herdr sessions no longer says "Connection
  failed": the dialog, the PC's card and the line under the header ask which to use, with that
  PC's own Ovis first as the main choice, the herdr sessions running beside it after it, and
  starting a new herdr last.
  ([#3636](https://github.com/devswha/ovis/pull/3636))
- On Windows with Git for Windows' ssh (the one Ovis uses when Git is installed), a program that
  happens to hold the local tunnel port when Ovis connects to an SSH PC no longer receives that PC's
  bridge access token: the connection waits for ssh to report that its own forward is open, and fails
  with ssh's own error when the port is taken. With Windows' own OpenSSH, which reports nothing of this
  to Ovis, the connection works as before. A program that takes the port on purpose can still share it
  with ssh on Windows; that case is not closed yet.
  ([#3666](https://github.com/devswha/ovis/pull/3666))
- Add a connection → SSH no longer looks empty in an open LAN window, which the PC keeps its list of
  known PCs from: one line now says where that list can be seen (on the PC itself, or from a device
  paired with it directly).
  ([#3517](https://github.com/devswha/ovis/pull/3517))
- Korean, and other text typed through an input method, keeps up with fast typing in the terminal
  again: the box that shows the syllable being composed measures its glyph once per glyph and font
  instead of on every change, which made the browser recalculate the whole page's style several
  times per key.
  ([#3596](https://github.com/devswha/ovis/pull/3596) by @Kuhave)
- A Codex visualization reference with a display mode Ovis does not know is drawn as its card
  instead of raw reference text. Each card's **Open preview** button names its file to a screen
  reader, and copying a selection of a card gives the file's name and the title on two lines,
  without the button's words.
  ([#3589](https://github.com/devswha/ovis/pull/3589))
- On a device that only watches, the rows of the composer's background tasks list answer again: a
  running task's detail and the fold of ended tasks open however often the pane draws, and so do
  the rows of an OMP pane's side conversations list. Since 0.5.2 they stopped answering as soon as
  the pane drew again with the list open, and stayed that way.
  ([#3618](https://github.com/devswha/ovis/pull/3618))
- A Windows PC whose Ovis state folder was migrated connects over SSH again: the bridge's launcher and
  the bridge itself no longer go through the migration junction (`.config\herdr-web-ui`), which a
  process an SSH session starts may not traverse, so adding it no longer waits minutes and ends
  "Bridge did not start". The bridge's part takes effect with the next remote bundle.
  ([#3673](https://github.com/devswha/ovis/pull/3673))
- Windows PCs reconnect over SSH after the Ovis state-directory migration, without failing to
  write the bridge launcher, start herdr in the desktop session or read startup status through an
  untrusted mount point. Registry paths with brackets are treated literally, and the bridge keeps
  starting from the user's home directory.
  ([#3633](https://github.com/devswha/ovis/pull/3633) by @yeongjo)
- After herdr restarts, the sidebar's row menu and the command palette no longer offer New worktree
  and Open worktree… for a moment on the earlier herdr's answer, which may be about another folder
  under the same workspace ID: the items come back once the new herdr's folder is checked.
  ([#3578](https://github.com/devswha/ovis/pull/3578))
- A workspace folder whose check for a git repository failed is no longer checked again each time
  workspaces change places or its PC is selected, only when the PC's workspaces change, the PC
  reconnects or herdr restarts.
  ([#3578](https://github.com/devswha/ovis/pull/3578))
- A link that opens New workspace with a WSL folder (`\\wsl$\…`, `\\wsl.localhost\…`) fills in that
  folder again, instead of leaving it out and showing another one.
  ([#3671](https://github.com/devswha/ovis/pull/3671))
- On macOS, the first terminal Ovis opens on a herdr-core core that a coding agent started with
  `herdr-core server start` is in colour too: it no longer keeps the agent's `NO_COLOR=1` (Claude
  Code drew there without colour) while later terminals were already fixed.
  ([#3688](https://github.com/devswha/ovis/pull/3688))
- Ctrl+Backspace in the terminal deletes the word before the cursor instead of one character: it
  sends Ctrl+W, in every program (in vim or nano Ctrl+W keeps its own meaning there). Input held
  after a disconnect drops that word too. A pane drawn as a mirror (a Windows PC's) keeps Ctrl+H,
  which Windows shells already read as the word erase.
  ([#3686](https://github.com/devswha/ovis/pull/3686))
- On Windows, Ovis no longer runs an `hc` it finds outside your profile folder while it looks for
  herdr-core: not one on the PATH in a folder such as `C:\tools`, which every account on the PC
  can write, nor one in Program Files, nor a bare `OVIS_HC_BIN=hc` found there. Set
  `OVIS_HC_BIN` to the full path of an `hc` kept elsewhere.
  ([#3687](https://github.com/devswha/ovis/pull/3687))

### Maintenance
- The self-hosted runner's client-build cache keeps each build under the CI run whose job built it,
  and a job restores only its own run's. Before, a pull request's run could hand in a build under
  the key of a new commit of main ahead of main's own run, and main's Integration and Browser
  jobs, and a release validated by that run, would have tested that build. The launcher installed
  on every runner host that uses the cache must be updated (copy `scripts/self-hosted-runner`
  again with `rsync -a`; no restart, which would cancel the jobs in flight); until then no build
  is restored there and every job builds.
  ([#3585](https://github.com/devswha/ovis/pull/3585))
- The runner's build cache takes a build in only from the container whose job handed it in, for a
  job that started once that container had: a claim naming the run of the slot's next job, or of a
  killed container's job that GitHub still lists as running, is refused, and so is a build an
  earlier job left in an outbox that could not be emptied. An old entry that cannot be removed is
  moved out of the names jobs read instead of being tried and logged every second.
  ([#3585](https://github.com/devswha/ovis/pull/3585))
- The Release run no longer runs the whole CI a second time when main's own CI run already passed
  the same commit: it takes that run, waiting up to 40 minutes for one still going, and still runs
  Fast checks itself, beside that wait and on GitHub's runner, where the unit tests the self-hosted
  runner skips run.
  It runs the whole CI itself whenever main's run is missing, failed, was rerun more than once or
  cannot be read. Its new `revalidate` input runs the whole CI in the Release run as before, and
  **Actions → Release validation** is a dry run of the decision that publishes nothing.
  ([#3567](https://github.com/devswha/ovis/pull/3567))
- Self-hosted CI runner: each runner slot has a docker network of its own. The runners of a PC
  shared one loopback so that `scripts/check.ts`'s slots, which are loopback ports, bounded the
  herdr-backed lanes of all of them, and a job on one slot could reach a server another job's tests
  kept there with no token, type into a pane behind it, and so run commands in that job's
  container. The slots are now lock files in a volume every runner mounts (`CHECK_SLOTS_DIR`), held
  with `flock`, with the same limit, queue and holder names. On such a launcher a herdr-backed lane
  of a commit from before stops at once and says to take main in. The launcher must be copied and
  restarted on each runner PC.
  ([#3628](https://github.com/devswha/ovis/pull/3628))
- Self-hosted CI runner: the launcher waits two seconds before every container of a slot, the first
  after its own start included, so the build cache never takes a job of a container that was killed
  with the launcher for the job of the container after it.
  ([#3628](https://github.com/devswha/ovis/pull/3628))

## [0.5.2] - 2026-11-10

### Added
- Settings → Devices and PCs → Account shows the account's server-provided plan name, PC slots,
  and relay data allowance under the signed-in row. A dismissible notice over the pane prompts to
  sign in, or names an account relay limit, once the Ovis relay announces a date from when it needs
  a sign-in or refuses this PC; until then nothing new shows.
  ([#3492](https://github.com/devswha/ovis/pull/3492))
- Alt+Enter (Option+Enter on a Mac) in the chat composer holds the message in the queued list: it
  never goes on its own, even when the agent is idle or queued messages send automatically, and goes
  only when you press its Send now. On a phone, a touch screen or a window 640 px wide or less, Alt+Enter
  stays a line break.
  ([#3463](https://github.com/devswha/ovis/pull/3463))
- Chat answers Hermes's dangerous-command approval (its CLI in English, in the default modern layout of
  Hermes 0.23 and the classic one) with an approval
  card: the command as Hermes draws it, its warning and its own choices, answered with its arrow keys
  and Enter. A panel that cuts the command or drops the warning gets no card, not even the generic
  one, and stays for the terminal to answer.
  ([#2888](https://github.com/devswha/ovis/pull/2888))
- Typing `/` in a Letta Code pane's Chat lists Letta's own commands with their descriptions, and the
  skills in `~/.letta/skills` and the project's `.agents/skills`. Commands that open one of
  Letta's own screens are marked Terminal.
  ([#3424](https://github.com/devswha/ovis/pull/3424) by @homebodify)
- Letta Code's `/model` opens as a card in Chat: pick one of the models its picker shows, show
  the tab beside it, or search every model of the tab, then confirm the reasoning level it offers.
  Cancel closes the picker. Other reasoning levels stay in the Terminal.
  ([#3298](https://github.com/devswha/ovis/pull/3298) by @homebodify)
- Settings > Experimental > OMP on macOS herdr-core: chat from the session it holds open. On, the chat of
  an omp started with `omp -c` (or any resume) shows once omp writes its first turn, instead of falling
  back to the terminal. Off by default.
  ([#3376](https://github.com/devswha/ovis/pull/3376))
- The connection server can put right a PC reached over SSH whose Ovis cannot update itself (started
  by hand, or too old to take an update asked for from another PC): `POST /api/machines/install`
  installs Ovis there with its official installer at this app's release, or restarts it through its
  own launcher, then updates and connects it again. It can also give a PC with no Ovis yet one the
  same way. SSH uses keys only, and a refusal says what to do. The PC's card offers it in a later
  release.
  ([#3313](https://github.com/devswha/ovis/pull/3313))
- Experimental, off by default (Settings → Experimental → PCs → Start a replaced server again): an
  install over SSH that replaces a server started by hand, and then fails or is cancelled before
  anything was installed or launched in its place, starts that server again as it was (the same
  program, arguments, folder and environment, its token included) on Linux. It is not started again
  once a replacement may be on its way, when another server holds its address or the session's
  socket, or where no faithful copy of it can be made (macOS among them); the job then says so. When
  off, a failed replacement leaves that server stopped, as before.
  ([#3378](https://github.com/devswha/ovis/pull/3378))
- The server can update every PC added here, through the relay or over SSH, from this PC: each PC on
  the list tells whether it has an Ovis update it can take, and this PC's owner can start it for one PC
  or all of them, with each PC's steps and, when one fails, why. The buttons for it come with a later
  update of the app's screens.
  ([#3309](https://github.com/devswha/ovis/pull/3309))
- The Overview counts your PCs as Ready or Needs you (with how many are offline), lists at most
  three that need you with what each needs, and shows your PCs in a dense table you can filter.
  ([#3284](https://github.com/devswha/ovis/pull/3284))
- Each paired PC shows how this device reaches it right now (same network, Tailscale or relay)
  with its measured round trip, and the Overview summarizes how many PCs are reachable now.
  ([#3284](https://github.com/devswha/ovis/pull/3284))
- A PC's details open beside the table without connecting to it, and a never-seen PC says so
  instead of showing a made-up time.
  ([#3284](https://github.com/devswha/ovis/pull/3284))
- The connection map moved to Relay: a diagram for up to eight PCs on a wide screen, a list of
  relays and PCs otherwise. A wire moves only while this device checks the PC.
  ([#3284](https://github.com/devswha/ovis/pull/3284))
- Adding or joining a PC is a sheet that starts pairing on the first confirmation, says which of
  four steps it is on, waits for the approval with its time limit, stops at Ready until you open
  the PC, and renews the connection before reading account introductions.
  ([#3284](https://github.com/devswha/ovis/pull/3284))
- `GET /api/relay` reports why the relay is not online as a fixed `error_code` (such as
  `relay_unreachable` or `pass_required`), beside the `error` sentence, so an app can say it in its
  own words and tell whether the PC tries again by itself.
  ([#3304](https://github.com/devswha/ovis/pull/3304))
- The relay can refuse new device sessions to a PC whose relay pass allows none (account limits, such as
  a relay data limit): while passes are enforced, a client the PC identifies as a device new to it closes
  `4403`. The PC's own devices, reconnecting or not, and the sessions already open stay.
  ([#3484](https://github.com/devswha/ovis/pull/3484))
- Relays and PCs accept a second relay pass form that can say whether new client sessions to the
  PC are allowed; the relay does not act on it yet. A PC now tells the account service which pass
  forms it reads, and shows `new_sessions: false` in the pass part of `GET /api/relay` while the
  relay says its pass holds and the pass says so.
  ([#3345](https://github.com/devswha/ovis/pull/3345))
- A PC connected over SSH or through the relay can be moved to herdr-core from the PC in front of you:
  its move routes are forwarded under the PC, every PC's move can start at once
  (`POST /api/machines/runtime/move-all`), and the PC list carries whether each PC has moved yet
  (`runtime_move`). Only the owner may, from any device the owner signed in or paired to drive this
  PC (the owner's phone or other PCs through the relay too); never an open LAN visitor, a Portal visitor
  or a device that only watches. An Ovis too old for it says to update Ovis on that PC first.
  ([#3312](https://github.com/devswha/ovis/pull/3312))

### Changed
- The context ring beside the model only shows; its number is in the tooltip.
  ([#3431](https://github.com/devswha/ovis/pull/3431))
- A long tool output in the chat now shows only its beginning instead of scrolling inside a small
  box: past 30 lines, its first lines with "Show all N lines" below, as a code block does; a very
  long line, its first 1,000 characters with "Show all N characters".
  ([#3482](https://github.com/devswha/ovis/pull/3482))
- Conversation search no longer keeps an empty strip under the list before you search.
  ([#3482](https://github.com/devswha/ovis/pull/3482))
- The recovered-text notice after a herdr restart is shorter and still says nothing is sent. For a
  pane without a message box it now says to copy the text and paste it where you need it.
  ([#3482](https://github.com/devswha/ovis/pull/3482))
- A file that cannot be opened says why: signed out, not allowed, missing, too many requests, a
  server error or no connection.
  ([#3433](https://github.com/devswha/ovis/pull/3433))
- Settings → Devices and PCs: Check now sits at the end of this PC's own row, sized to it, instead of on
  a line of its own where it was unclear what it belonged to.
  ([#3440](https://github.com/devswha/ovis/pull/3440))
- The header and tab row are one compact line, with New workspace as the `+` beside the logo, and
  the sidebar's search icon is gone: Ctrl/⌘+K still filters. Shortcut hints follow the platform
  (Ctrl on Linux and Windows).
  ([#3430](https://github.com/devswha/ovis/pull/3430))
- On a phone the header counts the sessions working (a blue dot) and the ones finished unseen (a
  green check) beside More, whose dot counts the waiting ones; pressing the counts opens the drawer.
  ([#3430](https://github.com/devswha/ovis/pull/3430))
- On a phone the workspace drawer takes about four fifths of the screen, leaving the page beside it
  to tap it closed; its PCs have no `+` of their own (the drawer's header has one), and their fold
  lines up with the rows' `…` menu.
  ([#3430](https://github.com/devswha/ovis/pull/3430))
- Closing a tab names the pane it closes, or how many.
  ([#3430](https://github.com/devswha/ovis/pull/3430))
- The command palette offers New worktree, Open worktree… and Earlier sessions… for the selected
  pane's workspace, the same actions its sidebar row menu has.
  ([#3481](https://github.com/devswha/ovis/pull/3481))
- The rename pane and rename tab dialogs put the name's caption above the field, as the other
  dialogs do.
  ([#3481](https://github.com/devswha/ovis/pull/3481))
- A pull request error on this PC names the PC too when several PCs are shown, as it already does for
  another PC.
  ([#3481](https://github.com/devswha/ovis/pull/3481))
- Only one setup at a time connects to a PC over SSH, whatever herdr session each names: a second
  one, for another session or another PC saved at that address, waits until the first ends. An
  alias of a host, or its default port given, is the same PC (as `ssh -G` resolves it).
  ([#3313](https://github.com/devswha/ovis/pull/3313))
- Connecting to a PC whose own Ovis has just started waits for its first check for releases,
  rather than reading that it offers no update.
  ([#3313](https://github.com/devswha/ovis/pull/3313))
- An install over SSH whose installer fails after its download, once it replaced a server started by
  hand, says another Ovis may have been installed in its place, rather than that none runs there.
  ([#3378](https://github.com/devswha/ovis/pull/3378))
- Changing what runs on another PC from here is the owner's, from any device he signed in or paired
  himself (this PC, its token or Tailscale login, his phone or other PCs paired directly or over the
  relay): updating a PC's bridge or its Ovis, approving what a PC's setup installs, turning a PC on
  (which may update it) and turning automatic PC updates on. A visitor of an open install with nothing
  paired, a Portal visitor and a device that only watches can no longer do these.
  ([#3309](https://github.com/devswha/ovis/pull/3309))
- The update-available line can be closed: it stays closed on this device for that release and
  comes back for the next one, as the update-done line already did. Settings still offers the update.
  ([#3485](https://github.com/devswha/ovis/pull/3485))
- The alerts repair line on a phone keeps to one line, with Close at its right end; why a repair
  failed is still shown in full.
  ([#3485](https://github.com/devswha/ovis/pull/3485))
- A phone's More menu folds its find items into Find… and the open pane's and tab's actions into
  Pane and tab…, each opening a sheet of its own; nothing was removed.
  ([#3485](https://github.com/devswha/ovis/pull/3485))
- The setup guide's agents screen is tighter on a phone, so Start comes into view sooner.
  ([#3485](https://github.com/devswha/ovis/pull/3485))
- A connection that drops and is back within 4 seconds, as when the PC's Ovis restarts for an update, no
  longer flashes "Reconnecting…" in the terminal, the header and the status bar. A longer drop is shown as
  before, and at once when typed input is held for it, the pane was held by another app, or you press a key,
  click or type (dictation and input methods included) anywhere in Ovis meanwhile.
  ([#3317](https://github.com/devswha/ovis/pull/3317))
- app.ovis.sh now opens on a sign-in screen, with pairing by QR code or code and PCs paired
  without an account one link away.
  ([#3284](https://github.com/devswha/ovis/pull/3284))
- The hosted relay app is now a compact console: a sidebar (a bottom tab bar on a phone) with
  Overview, PCs, Devices, Relay and Settings, each a link of its own that Back returns from.
  ([#3284](https://github.com/devswha/ovis/pull/3284))
- Settings rows say what they do (Play sounds, Show pictures in the terminal), and a search result
  lands on its group.
  ([#3432](https://github.com/devswha/ovis/pull/3432))
- Settings reads more clearly: each page but About has one line under its title saying what it
  holds, the external alerts note is one short line, About's note on the Herdr app's terminals says
  what it switches with a link to the steps, and the shortcuts search has the same magnifier as
  the settings search.
  ([#3480](https://github.com/devswha/ovis/pull/3480))
- The terminal and chat font sizes can be typed in the stepper's place; a size out of range is
  refused.
  ([#3480](https://github.com/devswha/ovis/pull/3480))
- The move to herdr-core says what does not move above the plan's list, before Move everything.
  ([#3480](https://github.com/devswha/ovis/pull/3480))
- Release notes' short summary scrolls with Settings; only the full changelog keeps its own box.
  ([#3480](https://github.com/devswha/ovis/pull/3480))
- The sidebar is denser, after herdr-app's list: one-line workspace rows, a branch shown while the
  pointer is on its row, and worktree names without herdr's `worktree-` prefix and hash. Settings →
  Sidebar rows → Two lines keeps the previous look.
  ([#3276](https://github.com/devswha/ovis/pull/3276))
- A waiting agent shows the same small `?` on its row and on its workspace's row; working is a dot
  and an unread finish a check, in the same place. A status change no longer moves the row under
  the pointer, or under a finger for a second after it lifts.
  ([#3276](https://github.com/devswha/ovis/pull/3276))
- Settings → Agents order has a new default, Waiting first: herdr's order with the agents that need
  you on top, each saying how long it has waited once the app saw the wait begin, and the resting
  ones folded into one `+N resting` line. A saved Workspaces or Activity order is kept, and the
  workspace list keeps herdr's order.
  ([#3276](https://github.com/devswha/ovis/pull/3276))
- Each PC's load (CPU and memory) stays off until it is chosen in Settings.
  ([#3276](https://github.com/devswha/ovis/pull/3276))

### Removed
- The composer's Compact context button.
  ([#3431](https://github.com/devswha/ovis/pull/3431))

### Fixed
- A sign-in made with Ovis 0.5.1 or earlier no longer makes Settings read the account twice, or a
  PC's enrollment fail once, the first time its access is renewed.
  ([#3513](https://github.com/devswha/ovis/pull/3513))
- When another tab signs in to a different account, the Account section and the hosted app's PC
  list no longer show that account's PCs or sign-in methods under the first account's heading, and
  a PC being added is no longer written to the other account's list. They are read again as the
  account now signed in.
  ([#3511](https://github.com/devswha/ovis/pull/3511))
- Removing a device from the account now also cuts it off on a PC where another device's row was
  moved onto that key by a link after the removal was signed. Such a row was taken for a new
  pairing of the key on that PC, so the removed key stayed admitted there.
  ([#3510](https://github.com/devswha/ovis/pull/3510))
- Signing out of a sign-in made with Ovis 0.5.1 or earlier now ends it even when another tab of
  this version renewed its access at the same moment. The page showed signed out, and a reload
  signed back in.
  ([#3519](https://github.com/devswha/ovis/pull/3519))
- The hosted app's PC list no longer draws one account's PCs after another tab signed in to a
  different account, while the list was on its way or when the new account's list cannot be read.
  ([#3519](https://github.com/devswha/ovis/pull/3519))
- Agy's Chat view no longer drops to the terminal on a fresh start screen, during its first turn
  before the transcript is written, or while a turn writes its history.
  ([#3457](https://github.com/devswha/ovis/pull/3457) by @jimbb)
- An agy or grok pane whose turn ended on a background task (a deploy, a CI watch, a test run) or
  an agy `schedule` timer reads BG, not DONE, and alerts its finish once the turn that task's end
  starts is over; a timer due within a day is held until it is due,
  while its agy process lasts.
  ([#3436](https://github.com/devswha/ovis/pull/3436) by @jimbb)
- One held message shows its count beside it, as two or more do.
  ([#3431](https://github.com/devswha/ovis/pull/3431))
- Screen readers hear which PC an approval card belongs to.
  ([#3431](https://github.com/devswha/ovis/pull/3431))
- On a phone or tablet, a file name a tool card links to can be selected and copied again: the copy
  took an empty string. A tap still opens the file.
  ([#3296](https://github.com/devswha/ovis/pull/3296) by @Yoonwoo-Ha)
- A Claude Code pane waiting on a long CI run, deploy or test suite over several turns no longer
  reads DONE and alerts "work finished" once its first rest is 30 minutes old: each rest is held
  on its own, and a `Monitor` or `/loop` wakeup the turn started holds it too.
  ([#3435](https://github.com/devswha/ovis/pull/3435) by @jimbb)
- A Claude pane at rest no longer flips back to working, with a Stop button, when its last
  background subagent, command or Workflow ends before herdr reports again.
  ([#3360](https://github.com/devswha/ovis/pull/3360))
- A Claude session's background task count no longer includes another session's subagents when
  its `subagents` folder is a link, and a huge `subagents` folder is no longer listed in full.
  ([#3360](https://github.com/devswha/ovis/pull/3360))
- A Claude pane whose turn ended while a Workflow runs in the background rests and shows it is
  waiting on that work, instead of reading as working with a Stop button.
  ([#3269](https://github.com/devswha/ovis/pull/3269) by @Noobear)
- With "Enter sends" off, AltGr+Enter on Windows and Cmd+Option+Enter on a Mac no longer send the
  message: only Ctrl+Enter or Cmd+Enter without Alt sends. Neither key picks from an open
  completion menu any more.
  ([#3468](https://github.com/devswha/ovis/pull/3468))
- With the interface in Korean, Korean typed in the message box keeps its words whole when a line
  wraps, as the rest of the app does, instead of breaking mid-word. A word longer than a line still
  breaks.
  ([#3474](https://github.com/devswha/ovis/pull/3474))
- Copilot Chat stays on its session when Copilot refreshes its log's timestamps after a log
  rotation, and an Ovis started after a rotation finds the session in the log's copies when none
  was pruned.
  ([#3086](https://github.com/devswha/ovis/pull/3086) by @YuuuXie)
- Screen readers hear one heading per view.
  ([#3433](https://github.com/devswha/ovis/pull/3433))
- On macOS, closing the desktop app's window while it is full screen (Cmd+W or the red button) no
  longer leaves a black screen behind: the window leaves full screen first, then goes to the tray.
  ([#3315](https://github.com/devswha/ovis/pull/3315))
- With File viewer set to panel and a file docked, a file link or web link clicked or tapped in a
  pane that is not the selected one opens again. Before, the click selected the pane and closed
  the docked file, and the link never opened.
  ([#3467](https://github.com/devswha/ovis/pull/3467))
- An SSH-added PC no longer starts a second herdr when a session is already running there.
  ([#3409](https://github.com/devswha/ovis/pull/3409))
- A PC already using the empty herdr that the bridge started earlier keeps it until that herdr stops
  or the PC is reconnected with a session choice.
  ([#3409](https://github.com/devswha/ovis/pull/3409))
- On herdr-core, a core that Ovis happens to start no longer hands Ovis's own environment (`PORT`,
  `HOST`, `OVIS_*`, `HERDR_WEB_*`, `HERDR_PLUGIN_*`, and the herdr pane Ovis was started from) to
  every pane, so a dev server in a pane no longer takes Ovis's port.
  ([#3342](https://github.com/devswha/ovis/pull/3342))
- Looking for herdr-core no longer runs an `hc` or `herdr-core` from a folder another account can
  change on Linux and macOS, nor lets one it runs find its helpers in such a folder, and the usual
  install places now come before the PATH (on Windows too). A path set in `OVIS_HC_BIN` is still
  run as named. A sticky folder further up (like `/tmp`) is allowed, and on macOS so is Homebrew's
  `admin`-writable `/opt/homebrew` and `/usr/local`, where another administrator could change it.
  When no herdr-core is found, the error names each one passed over and why. Where accounts come
  from a directory service (as with sss on Fedora and RHEL) a group-writable `~/.local/bin` is not
  trusted: run `chmod g-w ~/.local/bin` or set `OVIS_HC_BIN`.
  ([#3477](https://github.com/devswha/ovis/pull/3477))
- A Portal visitor that drives a PC can no longer switch its runtime between herdr and herdr-core,
  nor read its herdr-core session and runtime switch facts.
  ([#3477](https://github.com/devswha/ovis/pull/3477))
- Screen readers hear which PC the header belongs to, and the phone drawer is a modal dialog while
  it is open.
  ([#3430](https://github.com/devswha/ovis/pull/3430))
- A header tab's agent logo sits on the middle of its tab, level with its name, instead of a few
  pixels above it.
  ([#3316](https://github.com/devswha/ovis/pull/3316) by @Yoonwoo-Ha)
- On herdr-core, a pane running an agent that does not report itself (Letta Code, Devin) is named
  after that agent from the process in front of it, instead of showing as a plain terminal. Grok
  Build shows as Grok instead of `grok-build`.
  ([#3308](https://github.com/devswha/ovis/pull/3308))
- On herdr-core, a pane on another machine is named after its agent the way that machine's own
  platform names programs: a Windows machine's `letta.cmd` shows as Letta when Ovis runs on Linux,
  and a Linux machine's Command Code (`cmd`) is no longer hidden as the Windows command prompt when
  Ovis runs on Windows. Where the machine's platform cannot be told, such a pane names no agent
  rather than a wrong one. A terminal started directly as an agent is named from that start only
  while the process it started is still the one in front, so a pane started as `claude` that now
  runs Codex is Codex.
  ([#3347](https://github.com/devswha/ovis/pull/3347))
- With herdr-core, splitting a pane whose folder was deleted (a removed worktree) opens the new
  shell in the home folder. herdr-core refused to start it.
  ([#3509](https://github.com/devswha/ovis/pull/3509) by @Danipulok)
- A Hub account hidden from usage stays unread after Ovis restarts, even when its credential has moved
  to another file on the Hub.
  ([#3428](https://github.com/devswha/ovis/pull/3428))
- A hidden Hub account listed under many files stays unread whichever of its files changes email, and
  when what Ovis learned of hidden accounts is too large to save, the next start reads no Hub account
  instead of trusting an older list that knows less of them (unless the disk refuses that write too,
  which leaves the older list in place).
  ([#3456](https://github.com/devswha/ovis/pull/3456))
- A hidden Hub account stays unread when it moves under the same file name and then changes its email,
  when it is listed under many files at once, and another account at its old auth index (one without
  an email, or one hidden by its workspace alone) is no longer kept unread as if it were the hidden one.
  ([#3451](https://github.com/devswha/ovis/pull/3451))
- A Hub account hidden right after a Hub sign-in stays unread when its credential then moves to another
  file: the account it was shown as is no longer forgotten at the sign-in.
  ([#3445](https://github.com/devswha/ovis/pull/3445))
- Letta Code's chat opens on herdr-core, and on herdr without its Letta integration: with no session
  report, the conversation Letta's own project record names is used, under the same checks as before.
  ([#3324](https://github.com/devswha/ovis/pull/3324))
- The check of another Letta pane's project record no longer blocks the server on a slow mount, and
  no longer counts a record swapped for a link or a decoy, or one gone from its path, as that folder's own.
  A record gone only for a moment, rewritten while it is read (even at the same size and time), cut short
  or unreadable as Letta's, or one that fails once opened, still counts as a claim.
  ([#3351](https://github.com/devswha/ovis/pull/3351))
- Letta Code panes on herdr-core show working and done, from Letta's own local messages, or for a
  cloud conversation from the spinner Letta puts in its terminal title, where no report gives a status.
  ([#3331](https://github.com/devswha/ovis/pull/3331))
- Two Ovis servers that find a dead holder of a herdr session's move lock can no longer both move it: the
  lock is now flock on a file in the session's folder, which the kernel alone arbitrates and nothing removes
  to take. A refused move no longer advises deleting the lock socket.
  ([#3379](https://github.com/devswha/ovis/pull/3379))
- An image an omo tool shows, such as a picture it displays or an image file it reads, now appears
  in the chat view: it was dropped from the conversation.
  ([#3421](https://github.com/devswha/ovis/pull/3421))
- A question omp asks that Ovis shows as a "Waiting for input" card stays collapsed after you collapse
  it: it reopened each time omp's status row ticked its elapsed time
  ([#3412](https://github.com/devswha/ovis/issues/3412), reported by @zerodice0).
  ([#3413](https://github.com/devswha/ovis/pull/3413))
- A collapsed "Waiting for input" card for an omp question also stays collapsed with omp's other
  status-line presets (ascii, Nerd Font, the box shape): it reopened each time their status row ticked.
  ([#3417](https://github.com/devswha/ovis/pull/3417))
- Cancelling an update of another PC asks that PC's own Ovis to stop that update only (by the id its
  install request was given), while it still checks or builds,
  and says it stopped only once that PC confirms it; otherwise (an older Ovis, or one already restarting)
  it says the update may still finish there, never that it ended.
  ([#3384](https://github.com/devswha/ovis/pull/3384))
- An install over SSH that finds an older Ovis there updates it only to the release and build shown
  (this app's own), and cancelling that install stops its update there too.
  ([#3384](https://github.com/devswha/ovis/pull/3384))
- One install or setup per PC holds even when ssh cannot resolve an address, and resolving addresses no
  longer holds the server up.
  ([#3384](https://github.com/devswha/ovis/pull/3384))
- Cancel now stops an automatic bridge update that is already running, not only one waiting its
  turn, and a bridge update no longer starts while the PC's own Ovis updates itself.
  ([#3313](https://github.com/devswha/ovis/pull/3313))
- Starting a replaced server again (experimental) counts a server on the herdr session only while it is
  still the very process its registration names, waits for the one it started itself, and probes the
  port that server listened on; it does not start anything while this app is stopping.
  ([#3403](https://github.com/devswha/ovis/pull/3403))
- An install from the desktop app updates the PC's older Ovis to this app's own build, as the other
  runtimes do, when that build was made from a clean tree.
  ([#3403](https://github.com/devswha/ovis/pull/3403))
- On Linux and macOS, Pi's model picker and other dialog cards appear in fresh sessions with an
  extension's footer status line, even when the usage line starts with `$0.000` before any tokens
  have been used. On Windows, an extension's footer status line can still hide these cards.
  ([#3300](https://github.com/devswha/ovis/pull/3300) by @hrudek)
- Portal's sign-in now starts only on Portal v2.7.3 or later. An older Portal let a session cookie
  from the short address pass for another identity that took the same name while Portal was down;
  Start now refuses it and says to update Portal or start without a sign-in. First reported and
  fixed by @rabbitson87 in [#3288](https://github.com/devswha/ovis/pull/3288).
  ([#3418](https://github.com/devswha/ovis/pull/3418))
- Sign in to Ovis on the relay tab of Add a connection opens the Ovis sign-in page in a new tab,
  with the code filled in, and comes back signed in, instead of sending you to Settings.
  Keyboard focus follows the sign-in steps, completion stays available to screen readers, and
  cancelling before the sign-in page opens closes the blank tab. Once opened, the page stays
  open, but its cancelled code cannot sign this window in. If the link page is unavailable,
  sign-in uses a device provider offered by the account service.
  ([#3314](https://github.com/devswha/ovis/pull/3314))
- At 200% zoom the theme cards in Settings → Appearance no longer slide under the scroll arrows.
  ([#3432](https://github.com/devswha/ovis/pull/3432))
- A failed update is announced to screen readers as an alert.
  ([#3432](https://github.com/devswha/ovis/pull/3432))
- With large text on a phone, About's update row wraps its version, state and button instead of
  stacking the version one letter per line and pushing the button off screen.
  ([#3480](https://github.com/devswha/ovis/pull/3480))
- Settings chips sit further apart on touch screens, and the composer buttons row no longer shows
  a decorative sparkle.
  ([#3480](https://github.com/devswha/ovis/pull/3480))
- On a phone, a vertical swipe begun on a code block in a sheet (a Markdown file's preview) scrolls
  the document again; it scrolled nothing before.
  ([#3471](https://github.com/devswha/ovis/pull/3471))
- On a phone, a vertical swipe begun on a Mermaid diagram or on an image that is loading or failed
  to load, in a sheet (a Markdown file's preview), scrolls the document again; it scrolled nothing
  before.
  ([#3486](https://github.com/devswha/ovis/pull/3486))
- Screen readers hear which PC an agent row belongs to.
  ([#3276](https://github.com/devswha/ovis/pull/3276))
- Sidebar rows no longer leave wide gaps: a workspace's branch follows its name and gives way before
  the name does, the state sits at the row's end, and under a mouse the ⋯ shows just before the
  state, over the faded end of the row's words, instead of pushing the name aside. The Agents list's
  one-line rows do the same.
  ([#3446](https://github.com/devswha/ovis/pull/3446))
- A PC added over SSH with "Use Default session" (offered when it runs both herdr and its own Ovis)
  starts herdr by itself again after that PC restarts, instead of stopping at "the herdr session
  chosen for this PC is no longer running".
  ([#3521](https://github.com/devswha/ovis/pull/3521))
- Installing Ovis on a PC that is not added yet no longer ends in a choice between that PC's Ovis
  and its herdr, which the install could not show: it connects to the herdr running there.
  ([#3521](https://github.com/devswha/ovis/pull/3521))
- Adding a PC over SSH now asks which to use when that PC runs both herdr and its own Ovis on
  herdr-core: before, a herdr running there was taken without a word, so the PC's herdr-core
  terminals could not be reached over SSH until that herdr was stopped. A PC already saved
  reconnects as before.
  ([#3515](https://github.com/devswha/ovis/pull/3515))
- Add a connection → SSH matches a config host to the Tailscale PC its name actually resolves to
  (hosts file, DNS or MagicDNS, waiting 1.5 s at most), so a host that only shares a PC's name no
  longer hides that PC, and two spellings of the same IPv6 address now match. A host also takes
  the HostName ssh would use, including one set under a later `Host *` block.
  ([#3343](https://github.com/devswha/ovis/pull/3343))
- The SSH list weighs Match blocks as ssh does (`host`, `originalhost`, `user`, `localuser`, `all`),
  and a host whose HostName depends on a condition it cannot weigh offline, such as `exec`, no
  longer claims a Tailscale PC. Neither does a host reached through ProxyJump or ProxyCommand.
  The list also follows the final pass a `Match final` line asks for, claims nothing once
  CanonicalizeHostname may change the name, and shows the User ssh would take first.
  ([#3362](https://github.com/devswha/ovis/pull/3362))
- The SSH list leaves out a host named in an included file when the Include sits in a block that
  does not apply to that host, as ssh does. A host from an Include under a condition it cannot weigh
  offline is listed without claiming a PC, and so is any host an included file left unread (too
  deep, too many files, or outside the home folder) could change.
  ([#3362](https://github.com/devswha/ovis/pull/3362))
- A changed hosts file or DNS answer counts the next time the SSH list opens, and the list's name
  lookups never pile up past 16 while a resolver hangs.
  ([#3362](https://github.com/devswha/ovis/pull/3362))
- An Include with a wildcard now reads a linked file (a dotfiles repo) as ssh does, when the file it
  links to is in the home folder. A link that leads outside it leaves the hosts it could change
  without a claimed PC.
  ([#3362](https://github.com/devswha/ovis/pull/3362))
- The SSH list reads ProxyCommand and ProxyJump, quoted `Match exec` commands and `Match final`
  as ssh does. It claims no PC for a host that an Include with a `%` token or `${VAR}`, a
  CanonicalizeHostname, or an Include wildcard matching more files than it reads could change.
  ([#3362](https://github.com/devswha/ovis/pull/3362))
- A long Host pattern in the ssh config, or one Host alias repeated thousands of times, no longer
  stalls the server while the SSH list is read.
  ([#3362](https://github.com/devswha/ovis/pull/3362))
- On Linux with glibc, an Include wildcard in the ssh config (`Include conf.d/*/*`) is never read
  from outside the home folder, not even through a folder swapped for a link after it was checked,
  and what it matched is opened through the folder it listed; the hosts such a folder could change
  claim no PC, nor does any host after an Include a matched file of which could not be opened.
  Elsewhere (macOS, Windows, Linux without glibc) a wildcard Include's folders are listed by path,
  which gives names only: a name from outside home can be listed and a file missed, so any host the
  files found that way name or set an option for, and any host after that Include, is listed
  without claiming a Tailscale PC. A wildcard looks at 1024 folder entries at most across the
  config: with glibc it stops reading a folder after at most one more 32 KiB read past them, and
  elsewhere the folder is read whole first.
  ([#3387](https://github.com/devswha/ovis/pull/3387))
- The SSH list keeps the files a wildcard matches in ssh's order, and claims nothing for a host that
  an Include of another user's home (`~user`) or a pattern it cannot match exactly (`[[:digit:]]`)
  could change.
  ([#3387](https://github.com/devswha/ovis/pull/3387))
- The SSH list keeps a row for each Tailscale PC it lists within its 200-row limit, so many config
  hosts (such as ones a skipped Include leaves undetermined) no longer push a PC off the list.
  ([#3387](https://github.com/devswha/ovis/pull/3387))
- Connect SSH PCs running herdr-core through their own verified Ovis server, with a choice beside
  running herdr sessions and a runtime label on the PC. A PC whose chosen Ovis has stopped waits for
  it to come back (after a reboot, say) and starts nothing in its place; setting it up again offers to
  start a new herdr instead. PCs with no chosen runtime and no running sessions start herdr as before.
  An Ovis there that runs but cannot answer right now stays a choice instead of a new herdr being
  started, running herdr sessions are offered beside an older Ovis that does not list them, the
  bridge token never appears in a command on that PC, and the owner can list sessions on an Ovis
  without an access token from a paired device or their Tailscale login. Installing Ovis over an
  older herdr-core Ovis finds that server on its own socket, so it is never treated as gone while it
  still runs.
  ([#3422](https://github.com/devswha/ovis/pull/3422))
- Add a connection → SSH no longer hides a PC of your Tailscale login behind an ssh config host that only shares its
  name: a config host stands for a Tailscale PC only when its HostName reaches that PC (its machine name, MagicDNS
  name or Tailscale address), so an alias kept from before a rename no longer takes the place of the PC it once named.
  ([#3318](https://github.com/devswha/ovis/pull/3318))
- Saved preferences, seen finishes and the removed-accounts list are written through a fresh,
  exclusively created temporary file, flushed to disk before it replaces the old one, so a link left in
  the state folder can no longer receive them and a crash cannot leave them empty.
  ([#3438](https://github.com/devswha/ovis/pull/3438))
- In the Terminal view, a drag selection is shown over text that has a background colour of its
  own, as it is over plain text: those cells were copied but never highlighted.
  ([#3461](https://github.com/devswha/ovis/pull/3461))
- A chat whose transcript is rewritten in place while it keeps growing no longer shows the old
  history: the read waits for one refresh, and a transcript still being written then reloads its
  history once and keeps it while the writes go on.
  ([#3383](https://github.com/devswha/ovis/pull/3383))
- A chat whose transcript file is a symbolic link is read in one pass instead of three. Such a
  transcript is never digested, so any change to it (a change of its times alone, or an append)
  reloads its history.
  ([#3383](https://github.com/devswha/ovis/pull/3383))
- An open Claude Code chat of up to 16 MB no longer has its history reloaded about once an hour: a
  transcript whose times change while its bytes stay the same is no longer taken for a rewrite.
  ([#3227](https://github.com/devswha/ovis/pull/3227) by @bonecool999)
- The "Ovis vX is available." line no longer blinks out during the background update check every
  five minutes, which made the terminal under it jump: an update on offer stays offered until the
  check finds it gone.
  ([#3354](https://github.com/devswha/ovis/pull/3354))
- Plan limits stop reading a provider's sign-ins (for GitHub Copilot, `gh auth token` for each
  account) once every account of it is hidden in Settings or removed from Ovis. Before, hiding only
  changed what was shown. Each provider is still looked up once when the server starts or after a
  sign-in, so a new account is found; show one of its accounts again to find accounts added since.
  ([#3355](https://github.com/devswha/ovis/pull/3355))
- Usage no longer keeps a reading for every hidden account that has signed out: a hidden account
  missing for two searches is dropped, so the kept readings stop growing with every account ever
  hidden.
  ([#3423](https://github.com/devswha/ovis/pull/3423))
- Showing a hidden Hub account again in Plan limits reads only that account; the Hub's other
  accounts keep their current numbers instead of all being read again at once. A sign-in to a
  provider no longer reads that provider's hidden accounts again while their sign-ins are unchanged.
  ([#3364](https://github.com/devswha/ovis/pull/3364))
- On Windows, **Settings → About → Terminals** switches between herdr and the Herdr app's terminals
  (herdr-core), and the choice is kept across restarts; Windows still starts on herdr until you
  switch. Ovis also finds herdr where it is installed on Windows, so it no longer reports herdr as
  missing there.
  ([#3469](https://github.com/devswha/ovis/pull/3469))

### Maintenance
- A staging copy of the Ovis relay (`[env.staging]` in `relay/wrangler.toml`, deployed by hand) and
  `OVIS_RELAY_STAGING=1`, for testing relay passes end to end against Ovis's staging account service
  only. A relay pass now goes only to the relays of the account service that signed it; a pass saved
  before this change is asked for again once.
  ([#3302](https://github.com/devswha/ovis/pull/3302))

<!-- Earlier releases (0.1.0–0.5.1) remain in git history and GitHub Releases. -->

[Unreleased]: https://github.com/devswha/ovis/compare/v0.5.11...HEAD
[0.5.11]: https://github.com/devswha/ovis/compare/v0.5.10...v0.5.11
[0.5.10]: https://github.com/devswha/ovis/compare/v0.5.9...v0.5.10
[0.5.9]: https://github.com/devswha/ovis/compare/v0.5.8...v0.5.9
[0.5.8]: https://github.com/devswha/ovis/compare/v0.5.7...v0.5.8
[0.5.7]: https://github.com/devswha/ovis/compare/v0.5.6...v0.5.7
[0.5.6]: https://github.com/devswha/ovis/compare/v0.5.5...v0.5.6
[0.5.5]: https://github.com/devswha/ovis/compare/v0.5.4...v0.5.5
[0.5.4]: https://github.com/devswha/ovis/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/devswha/ovis/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/devswha/ovis/compare/v0.5.1...v0.5.2
