/**
 * What Appliance's window says to a person, all of it. The views take their
 * words from here, and test/words.test.ts looks for any they have of their own.
 *
 * | Word                 | Means only                                       |
 * | -------------------- | ------------------------------------------------ |
 * | Appliance            | The product                                      |
 * | app                  | A thing you get from the Catalogue and open      |
 * | project              | A thing you build in the Workspace               |
 * | Catalogue, Workspace | The two places                                   |
 * | board, card          | A project's screen, and one thing on it          |
 * | terminal             | Where a project's commands run                   |
 * | machine              | Only where what is kept apart is the subject     |
 * | app file             | What packaging makes                             |
 *
 * Everything is written in sentence case. What a system writes in Title Case
 * goes through `t`.
 */

import { systemOf, type System } from './tokens.ts';

/** Not capitals in a title, unless they are its first or last word, or go with the verb: “Turn On the Workspace”. */
const SMALL = /^(?:a|an|and|as|at|but|by|for|from|in|of|on|or|the|to|with)$/;

/** Sentence case to Title Case. A name in it stays as it is, if it is one word with a dot, or has its capitals. */
export const titled = (words: string): string => {
  const all = words.split(' ');
  return all
    .map((word, n) =>
      (n > 0 && n < all.length - 1 && SMALL.test(word) && all[n - 1] !== 'Turn') || /\w\.\w/.test(word)
        ? word
        : word.replace(/\p{L}/u, (letter) => letter.toUpperCase())
    )
    .join(' ');
};

const counted = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

export function wordsFor(system: System) {
  /** For a button, a command, a heading or a place: a Mac and GNOME have those in Title Case, Windows does not. */
  const t = (words: string) => (system === 'windows' ? words : titled(words));

  const turnOn = t('Turn on');
  const turnOff = t('Turn off');
  const installing = t('Installing…');
  const background = 'Works in the background, with no page';

  return {
    product: 'Appliance',
    catalogue: 'Catalogue',
    workspace: 'Workspace',

    /** Buttons that are in more than one place. */
    cancel: 'Cancel',
    close: 'Close',
    done: 'Done',
    open: 'Open',
    save: 'Save',
    stop: 'Stop',
    remove: 'Remove',
    discard: 'Discard',
    undo: 'Undo',
    tryAgain: t('Try again'),
    choose: 'Choose',
    chosen: 'Chosen',
    /** A button by what it does and to which, for assistive technology. */
    does: (what: string, to: string) => `${what.replace('…', '')} ${to}`,
    choice: (what: string, which: string) => `${what}: ${which}`,

    /** How something is. One word each, everywhere. */
    state: {
      running: 'Running',
      starting: 'Starting',
      stopping: 'Stopping',
      stopped: 'Stopped',
      failed: 'Failed',
      failures: (count: number) => `${count} failed`,
      missing: 'Not set up',
      done: 'Done',
      idle: 'Not run yet',
      ready: 'Ready',
      waiting: 'Not ready',
      exit: (code: number) => `Failed · exit ${code}`,
      /** For assistive technology, which may read it without what is round it. */
      of: (subject: string, state: string) => `${subject}, ${state.toLowerCase()}`,
    },

    /** The shared parts of src/states.ts. */
    states: {
      slow: 'This is taking longer than usual.',
      show: t('Show details'),
      hide: t('Hide details'),
      problem: 'Problem',
      warning: 'Warning',
      note: 'Note',
      checked: (when: string) => `Last checked ${when}.`,
      cancelled: 'Cancelled.',
      /** In a packaged app, which has the command inside. What people save is not in the app. */
      broken: 'Appliance needs to be installed again',
      brokenHelp: 'Part of it is missing. What you have saved is still there.',
      noCommand: 'The appliance command was not found on this computer. Install it, then try again.',
      oldCommand:
        'The appliance command on this computer is too old to check what it installs. Update it, then try again.',
    },

    /** Why something did not work, and what to do next. */
    causes: {
      full: 'The disk is full. Free some space, then try again.',
      notAllowed:
        'Appliance isn’t allowed to use a file or folder it needs. The details say which. Change its permissions, then try again.',
      noFile: 'The file isn’t there any more. Look for where it is now, or choose another.',
      notAnApp: 'The file is damaged or isn’t an app. Get a new copy, or choose another file.',
      tooLarge: 'The file is too large to be installed. Choose another.',
      blocked: 'It’s on the list of unsafe apps, so Appliance doesn’t install it.',
      settings:
        'Appliance’s settings file can’t be read. The details say where it is. Fix the file, then restart Appliance.',
    },

    window: {
      showTerminal: t('Show terminal'),
      hideTerminal: t('Hide terminal'),
      clearTerminal: t('Clear terminal'),
      customize: 'Customize',
      customizeHelp: 'Change this board’s toolbar and cards',
      shutDown: t('Shut down…'),
      shutDownHelp: 'Shut down the machine this project is on. Files are kept.',
      comment: 'Comment',
      commentHelp: 'While this is on, press anything to say what should change. Or right-click it at any time.',
      stopCommand: t('Stop command'),
      stopCommandHelp: 'Interrupt the command in the terminal. Press again to end the terminal session.',
      newProject: t('New project'),
      settings: 'Settings',
      settingsMenu: 'Settings…',
      plugins: 'Plugins',
      pluginsMenu: 'Plugins…',
      agents: 'Agents',
      projects: 'Projects',
      fromPlugins: t('From plugins'),
      switch: 'Catalogue or Workspace',
      elsewhere: (applet: string) => `Open the ${applet} from where you opened this.`,
      notSaved: 'Your change wasn’t saved',
      removed: 'This project was removed in another window.',
      changed: 'It was changed in another window. Look at it again first.',
    },

    /** The Catalogue's first page: what is here, what there is to get, and how to make one. */
    home: {
      title: 'Home',
      yours: t('Your apps'),
      all: (n: number) => `All ${n}`,
      background: 'Works in the background',
      updates: 'Update available',
      /** Both in one line. */
      both: (state: string, more: string) => `${state} · ${more}`,
      ours: 'From Appliance',
      more: t('More apps'),
      apps: 'Apps',
      every: 'You have every app in the Catalogue.',
      build: 'Make apps of your own on this computer.',
      start: t('Get started'),
      startWith: 'Get started with apps of your own',
    },
    browse: {
      welcome: 'Welcome to Appliance',
      welcomeHelp:
        'Apps you get here run in a space of their own, apart from your files. Each one says what it wants to reach before you install it.',
      loading: 'Looking for apps…',
      failed: 'The Catalogue can’t be shown',
      unreachable: 'The Catalogue can’t be reached',
      unreachableHelp: 'It may be down, or this computer may be offline. What you have installed still works.',
      unverified: 'The Catalogue couldn’t be verified',
      unverifiedHelp:
        'Appliance didn’t use this list, because it may have been changed by someone else. What you have installed still works.',
      failedHelp: 'What you have installed still works.',
      unavailable: 'Apps can’t be used on this computer yet',
      unavailableHelp: 'Appliance uses the “appliance” command to get and run apps. Once it is installed, try again.',
      offline: 'The Catalogue can’t be checked now',
      offlineHelp: 'You can look at this list, but not get anything from it. What you have installed still works.',
      unverifiedOld:
        'Appliance didn’t use the new list, because it may have been changed by someone else. You can look at the one from before, but not get anything from it. What you have installed still works.',
      offlineEmpty: 'It had no apps when it was last checked. What you have installed still works.',
      empty: 'The Catalogue has no apps yet',
      emptySoon: 'New apps show here once they are published.',
      emptyHelp: 'New apps show here once they are published. If you have an app file, you can add it yourself.',
      again: t('Check again'),
      search: 'Search',
      searchLabel: 'Search the Catalogue',
      category: 'Category',
      all: 'All',
      none: 'No apps match your search',
      /** Heard once the search is typed. */
      found: (n: number) => counted(n, 'app'),
      noneHelp: 'Try another word, or look in all categories.',
      showAll: t('Show all apps'),
      get: 'Get',
      /** It is being fetched. What it asks for comes after that. */
      getting: t('Getting…'),
      update: 'Update',
      installed: 'Installed',
      checked: (when: string) => `Checked ${when}`,
      checkedAt: (time: string) => `Checked at ${time}`,
      by: (publisher: string, vouched: string) => `${publisher} · ${vouched}`,
      firstParty: 'By Appliance',
      known: 'Known publisher',
      unknown: 'Unknown publisher',
    },

    installed: {
      title: 'Installed',
      myApps: t('My apps'),
      loading: 'Looking for your apps…',
      failed: 'Your apps can’t be listed',
      failedHelp: 'They are still on this computer, and nothing in them was changed.',
      empty: 'No apps yet',
      emptyHelp: 'Apps you get from the Catalogue are kept here, ready to open.',
      browse: t('Browse the Catalogue'),
      facts: (version: string, publisher: string, opens: boolean) =>
        `${version} · ${publisher}${opens ? '' : ` · ${background}`}`,
      /** A row that opens its page, for assistive technology. */
      row: (name: string, facts: string) => `${name}, ${facts}. What it can do`,
      uninstall: 'Uninstall…',
      openFile: t('Open an app file…'),
      /** The title of the dialog for it. */
      choose: t('Open an app file'),
      reading: (file: string) => `Reading ${file}…`,
      addFile: t('Add from a file'),
      file: 'Path of an app file',
      fileExample: {
        mac: '/Users/you/Downloads/journal.appliance.zip',
        windows: 'C:\\Users\\you\\Downloads\\journal.appliance.zip',
        linux: '/home/you/Downloads/journal.appliance.zip',
      }[system],
      fileHelp: 'An app file that someone gave you, or that you packaged yourself.',
      install: 'Install',
      installing,
      isInstalled: (name: string) => `${name} is installed`,
      notInstalled: (name: string) => `${name} wasn’t installed`,
      /** A file can have any name, so it is told apart from our own words. */
      quoted: (file: string) => `“${file}”`,
      noFile: 'The file wasn’t installed',
      another: t('Choose another file…'),
      unreadable:
        'the name of the file, or of a folder it is in, has characters that can’t be read. Rename it, then choose the file again.',
      notStopped: (name: string) => `${name} wasn’t stopped`,
      notUninstalled: (name: string) => `${name} wasn’t uninstalled`,
      askUninstall: (name: string) => `Uninstall ${name}?`,
      askUninstallHelp: 'What it has saved on this computer is deleted too.',
      doUninstall: 'Uninstall',
    },

    /** The page about an app. */
    page: {
      /** A card that opens it, for assistive technology. */
      card: (name: string, by: string, about: string) => `${name}, ${by}. ${about}`,
      back: 'Back',
      loading: 'Looking for this app…',
      gone: 'This app isn’t here any more',
      goneHelp: 'It is not installed, and the Catalogue doesn’t have it.',
      background,
      version: 'Version',
      have: 'You have',
      license: 'Licence',
      category: 'Category',
      about: 'About',
      can: (name: string) => `${name} can`,
      asksFirst: 'If it needs anything from this computer or the network, you’re asked before it is installed.',
      /** Beside the button that gets it. */
      unknown: (publisher: string) =>
        `Nobody vouches for ${publisher}. Get this app only if you know where it came from.`,
      canNothing: 'It can do nothing outside its own machine.',
      canLoading: 'Looking for what it can do…',
      failed: 'What it can do isn’t known now',
      failedHelp: 'Nothing about it was changed.',
      unusedSince: (when: string) => `Not used since ${when}`,
      neverUsed: 'Never used',
      takeBack: t('Take back'),
      askTakeBack: (text: string) => `Take back “${text}”?`,
      without: {
        closed: (name: string) =>
          `${name} needs this. If it is open it may stop, and it won’t open again until you install it again and allow this. What it has saved is kept.`,
        forgets: (name: string) =>
          `The next time it starts, ${name} won’t find what it saved there, and what it saves from then on is lost when it stops. What it saved before is kept. To allow this again, install it again.`,
        works: (name: string) =>
          `${name} works without this, from the next time it starts. To allow it again, install it again.`,
      },
      changed: 'This app changed while you were looking at it. Look again before you install it.',
      notTakenBack: 'The permission wasn’t taken back',
      again: t('Install again'),
      againHelp: 'To allow something you took back, install it again. What it has saved is kept.',
    },

    /** What is asked before an app is installed or opened. */
    asks: {
      unknown: (name: string) => `Install ${name} from an unknown publisher?`,
      unknownHelp: (publisher: string, signed: boolean) =>
        `It says it is by “${publisher}”, but ${
          signed ? 'nobody vouches for them' : 'it isn’t signed, so that can’t be checked'
        }. It runs apart from this computer’s own files. Install it only if you know where it came from.`,
      replaces: (what: string) => `It gets the data of ${what}, which you have.`,
      anyway: t('Install anyway'),
      needs: (name: string) => `${name} asks to`,
      /** One that is there already, and could do some things before. */
      more: (name: string) => `${name} also asks to`,
      without: 'It also works without these:',
      /** Under something that an app asks for, or was allowed. */
      notYet: 'Doesn’t work yet',
      nothingElse: 'It can do nothing else outside its own machine.',
      allow: t('Allow and install'),
      /** It is there already, in another version. */
      update: t('Allow and update'),
      installing,
      open: (name: string) => `Open ${name} from an unknown publisher?`,
      changed: 'It changed after you were asked, so this is a new question.',
      /** Where nothing before it says what changed. */
      fileChanged: 'The file changed after you were asked, so this is a new question.',
      openHelp: (publisher: string) =>
        `It says it is by “${publisher}”, but nobody vouches for them now. It runs apart from this computer’s own files. Open it only if you know where it came from.`,
      once: t('Open once'),
      remember: t('Open and remember for 30 days'),
      connect: (host: string) => `Connect to ${host}`,
      ownFiles: (name: string) => `Keep files of its own (${name})`,
      folder: (name: string, reads: boolean) =>
        `${reads ? 'Read' : 'Read and change'} a folder on this computer (${name})`,
      reached: (name: string) => `Be reached from this computer (${name})`,
      upTo: (parts: string[]) => `Use up to ${parts.join(', ')}`,
      processors: (n: number) => counted(n, 'processor'),
      /** Whole and half gigabytes are easier to read as such. */
      memory: (mb: number) => `${mb >= 1024 && mb % 512 === 0 ? `${mb / 1024} GB` : `${mb} MB`} of memory`,
      disk: (gb: number) => `${gb} GB of disk`,
      unclear: (id: string) => `Something this version can’t explain: ${id}`,
    },

    app: {
      starting: (name: string) => `Starting ${name}…`,
      slow: 'An app can take a minute the first time it is opened.',
      failed: (name: string) => `${name} didn’t open`,
      failedHelp: 'What you have saved in it is still there.',
      lacks: (text: string) =>
        `It needs this, which isn’t allowed now: “${text}”. To allow it, install the app again. What it has saved is kept.`,
      back: t('Back to installed'),
      itself: 'It stopped unexpectedly',
      stopped: (name: string) => `${name} stopped unexpectedly`,
      exit: (code: number) => `Exit code: ${code}`,
      noPage: 'It has no page to show.',
      noRecord: 'There is no record that it is installed, so its page can’t open. Install it again.',
      tooOld: 'The appliance command on this computer is too old to show this page. Update it, then try again.',
      noReason: 'it did not say why',
      notAFile: 'that is not a file',
    },

    build: {
      title: t('Build your own'),
      about:
        'The Workspace is where projects are made. Each one gets a place for its code, a terminal, a board of buttons and cards, and agents that can work on it. You can also change Appliance itself there.',
      first:
        'Your first one sets up a machine for building, which downloads tools and takes a few minutes. Apps you installed are not affected.',
      on: t('Turn on the Workspace'),
    },

    settings: {
      turnOn,
      turnOff,
      workspace: (on: boolean) => (on ? 'Turn off the Workspace' : 'Turn on the Workspace'),
      on: 'You build projects as well as use apps. Turning this off hides the Workspace and deletes nothing.',
      off: 'For building projects. You don’t need it to use apps.',
      both: t('Catalogue and Workspace'),
      together: 'Together',
      togetherHelp: 'One window, with a switch between them.',
      apart: 'Apart',
      apartHelp: 'A window each. Changing back to one closes the other window, and what runs in it stops.',
      apartLater: 'Each has its own window the next time Appliance opens.',
      openPlugins: 'Open Plugins',
      version: (is: string) => `Version ${is}`,
      newer: (is: string) => `Appliance ${is} is available`,
      openDownload: t('Open the download page'),
      look: t('Check for updates'),
      lookMenu: t('Check for updates…'),
      looking: 'Checking for updates…',
      newest: (is: string) => `Appliance ${is} is up to date`,
      notLooked: 'Appliance couldn’t check for updates. Make sure you’re online, then check again.',
      noLook: (name: string) => `${name} can’t check for updates, as it isn’t on the download page.`,
      plugins: 'Add pages, commands and more to Appliance.',
      comments: t('Comments on Appliance'),
      openComments: 'Open the comments on Appliance',
      commentsOn: 'An agent can work on these in the project “Appliance Desktop”.',
      commentsOff: 'Kept on this computer. Turn on the Workspace to have an agent work on these.',
      /** Asked about in an installed app, and off until then. */
      changes: t('Change Appliance itself'),
      doTurnOn: t('Turn on…'),
      doTurnOff: t('Turn off…'),
      turnChanges: (on: boolean) => `${on ? 'Turn off' : 'Turn on'} changes to Appliance itself`,
      changesOff:
        'For changing how Appliance looks and works, and for plugins with code. You don’t need it to use apps or build projects.',
      changesOn:
        'You can change how Appliance looks and works, and use plugins with code. That code can do anything on this computer that you can. Turning this off deletes nothing.',
      askChanges: {
        title: 'Turn on changes to Appliance itself?',
        /** `plugins` and `edited`: what is here already, and starts with a yes. */
        help: (plugins: string[], edited: boolean) => {
          const some = plugins.slice(0, 5).join(', ') + (plugins.length > 5 ? ' and others' : '');
          const here = [
            ...(edited ? ['your changes to Appliance'] : []),
            ...(plugins.length ? [`${counted(plugins.length, 'plugin')} with code (${some})`] : []),
          ].join(', and ');
          return [
            'Your changes and the code in plugins then run as part of Appliance. That code can do anything on this computer that you can, such as read your files and use your saved keys. Nobody checks it for you, so only add code from people you trust.',
            ...(here ? [`Changes and plugins with code that are already here will be used too: ${here}.`] : []),
            'Appliance restarts, and commands running in terminals and cards stop.',
          ].join('\n\n');
        },
      },
      askNoChanges: {
        title: 'Turn off changes to Appliance itself?',
        help: 'The original Appliance is used, and plugins with code stop. Your changes and plugins are kept. Appliance restarts, and commands running in terminals and cards stop.',
      },
      /** The desktop app that was there before this one, by the name that people know it by. */
      classic: 'Appliance Classic',
      classicHelp:
        'Servers and cloud, deploying, network rules, credential rules and teams are only in Appliance Classic.',
      openClassic: t('Switch to Appliance Classic…'),
      classicFailed: 'Appliance Classic didn’t open',
      classicStays: 'Nothing was changed.',
      changesAreOn: 'Changes to Appliance itself are on.',
      changesLater: 'Appliance can be changed the next time it opens.',
    },

    /** Making a project, and starting and stopping it. */
    project: {
      loading: 'Looking for your projects…',
      failed: 'Your projects can’t be listed',
      failedHelp: 'Their files are safe. Nothing in them was changed.',
      unavailable: 'Projects can’t be used on this computer yet',
      unavailableHelp:
        'Appliance uses the “appliance” command to run projects. Once it is installed, try again. Settings still works.',
      about:
        'A place for what you’re building. Its code, tools and servers stay inside it, apart from this computer’s own files.',
      name: 'Name',
      nameExample: 'Corner Shop',
      isolated: 'Give it a machine of its own',
      isolatedHelp:
        'Without this it shares a machine with your other projects, and they can reach each other’s files and servers. With it they can’t, but it uses more memory and disk. This can’t be changed later.',
      create: t('Create project'),
      firstTime: 'Setting up a machine takes a few minutes the first time, while its tools are downloaded.',
      needsName: 'Give it a name with some letters or numbers.',
      longName: 'Use a shorter name.',
      ownName: (name: string) => `Appliance uses the name “${name}” itself. Choose another.`,
      taken: (name: string) => `There is already a project called “${name}”.`,
      notMade: (why: string) => `It was not made: ${why}`,
      notRemoved: (name: string) => `${name} wasn’t removed`,
      starting: 'You can use its terminal when it’s ready.',
      stopping: 'Its files are kept.',
      stopped: 'Start it to use its terminal and cards. Its files are as you left them.',
      missing: 'Setup did not finish. Nothing has been built in it yet.',
      startingBar: (name: string) => `Starting ${name}…`,
      stoppingBar: (name: string) => `Shutting down ${name}…`,
      start: 'Start',
      setUp: t('Set up'),
      forget: t('Remove from list'),
      isReady: (name: string) => `${name} is ready`,
      isShutDown: (name: string) => `${name} is shut down`,
      startFailed: (name: string) => `${name} didn’t start`,
      stopFailed: (name: string) => `${name} didn’t shut down`,
      startFailedHelp: 'Its files are as you left them.',
      noStart: 'It did not start.',
      noStop: 'It did not shut down.',
      startFirst: 'Start the project first.',
      askConvert: 'Use your existing machine for building too?',
      askConvertHelp: (running: boolean) =>
        `This computer has a machine already, for things like deploys. This adds developer tools and a place for projects to it for good. What is on it is kept.${
          running ? ' It is running now, so it restarts, and anything on it stops for a moment.' : ''
        }`,
      convertRestart: t('Add tools and restart'),
      convertStart: t('Add tools and start'),
      askShutDownShared: 'Shut down the shared machine?',
      askShutDownSharedHelp: (names: string[]) =>
        `${names.join(', ')} and any deploys or agents on this computer stop. Files are kept.`,
      askShutDown: (name: string) => `Shut down “${name}”?`,
      askShutDownHelp: 'Whatever is running in it stops. Its files are kept.',
      shutDown: t('Shut down'),
    },

    board: {
      problem: 'This board can’t be read',
      problemHelp: 'Fix the file and restart. Nothing in it has been changed.',
      problemSave: 'This board’s file can’t be read. Fix the file, then restart Appliance.',
      edited: 'You’re using Appliance with your changes',
      editedHelp: 'To undo every change, go back to the original.',
      original: t('Use original…'),
      empty: t('Build this board'),
      emptyHelp:
        'Run a command below, then pin it to the toolbar. Add cards for what you want to keep in view, like tests, a server or a page.',
      addCards: t('Add cards'),
      loading: 'Loading…',
      loadingPage: (title: string) => `Loading ${title}…`,
      load: 'Load',
      run: 'Run',
      runAgain: t('Run again'),
      enlarge: 'Enlarge',
      shrink: 'Shrink',
      noAddress: 'No address yet. Load opens its settings.',
      noCommand: 'No command yet. Run opens its settings.',
      toolbarEmpty: 'Your toolbar. Run a command below, then pin it here.',
      askRun: (title: string) => `Run “${title}”?`,
      removed: (title: string) => `“${title}” removed`,
      pinned: (title: string) => `“${title}” is on the toolbar`,
      rename: 'Rename',
    },

    /** A web page that did not load, in a card or as an installed app's own. */
    web: {
      /** Below a project's page, where that is so. */
      shared:
        'Previews of different projects share their cookies. An agent in one project can read and change another’s.',
      /** Below a page that has another server of this computer in a part of it. */
      framed: (server: string) =>
        `A part of this page is empty. It comes from ${server}, and a card shows only its own server.`,
      /** The same of a frame that a page of the web has, or an app's own page. */
      framedHere: (server: string) =>
        `A part of this page is empty. It comes from ${server}, another server on this computer.`,
      failed: 'This page didn’t load',
      /** For assistive technology, wherever the person is by then. */
      failedIn: (name: string) => `A page in “${name}” didn’t load`,
      why: {
        hostNotFound: 'Its address wasn’t found.',
        unreachable: 'Nothing answered at its address.',
        timedOut: 'It took too long to answer.',
        certificate: 'A secure connection to it couldn’t be made.',
        processEnded: 'It stopped working several times.',
        engineUnavailable: 'The part of this computer that shows web pages is missing, or didn’t start.',
        other: 'The details say why.',
        refused: 'It can’t open here. The details have the address, to open in a browser.',
      },
      /** A link or a script of the page led to another one. */
      away: 'This page leads to another address',
      awayIn: (name: string) => `A page in “${name}” leads to another address`,
    },

    terminal: {
      inside: 'Commands run inside this project, not on your computer.',
      title: 'Terminal',
      stopHelp: 'Interrupt the command. Press again to end the terminal session.',
      pin: t('Pin to toolbar'),
      pinHelp: 'Keep the last command as a toolbar button',
      type: 'Type a command',
      command: 'Command',
    },

    /** Changes to Appliance itself. */
    self: {
      name: 'Appliance Desktop',
      check: 'Check',
      note: 'What this is',
      noteText:
        'A copy of Appliance’s source, for an agent to change. Right-click any part of the window to say what should be different, then send your comments from here. You can read every change that is made.',
      title: t('Changes to Appliance'),
      read: 'Read them first. Appliance has full access to your computer, and so will this code. When you use it, Appliance restarts, and commands running in terminals and cards stop.',
      readOnly:
        'This is what the agent changed in a copy of Appliance’s source. You can read it here. Appliance itself stays as it is, and runs none of it.',
      checking: t('Checking that it starts…'),
      use: t('Use and restart'),
      later: t('Not now'),
      file: (name: string, is: 'new' | 'removed' | 'changed') => (is === 'changed' ? name : `${name} (${is})`),
      line: (n: number) => `Line ${n}`,
      kept: 'Kept in Appliance Desktop',
      /** Without the Workspace. */
      keptHere: 'Comment kept in Settings',
      nothing: 'Nothing in Appliance’s source was changed.',
      toRead: 'There are changes to Appliance to read.',
      cantRead: 'The changes can’t be read',
      notUsed: (why: string) => `Not used: ${why}`,
      notDiscarded: 'The changes weren’t discarded',
      notUndone: 'Your changes to Appliance weren’t undone',
      nextTime: 'Your changes are used the next time Appliance opens.',
      originalNextTime: 'The original is used the next time Appliance opens.',
      askOriginal: 'Go back to the original Appliance?',
      askOriginalHelp:
        'Every change you made to Appliance itself is undone. Your apps, projects and boards stay. Appliance restarts, and commands running in terminals and cards stop.',
      doOriginal: t('Use original'),
    },

    agents: {
      title: 'Agents',
      about: 'Who can work on your comments. The one you choose here is offered first.',
      loading: 'Looking for your agents…',
      again: t('Check again'),
      from: (plugin: string) => `From ${plugin}`,
      pick: 'Choose…',
      pickFor: (what: string, name: string) => `${what} for ${name}`,
      runs: (command: string) => `Runs ${command}`,
      addKey: t('Add API key'),
      key: 'API key',
      keyFor: (name: string) => `API key for ${name}`,
      keyHelp: 'It stays on this computer. Projects can use it, but never see it.',
      removeKey: t('Remove key…'),
      account:
        'To use your Claude account instead, run “appliance agent login --oauth” in this computer’s own terminal, then check again.',
      askRemove: (name: string) => `Remove the key for ${name}?`,
      askRemoveHelp: (name: string) => `Projects can’t use ${name} until you connect it again.`,
      notRemoved: (name: string) => `The key for ${name} wasn’t removed`,
      notSent: 'Your comments weren’t sent',
      notDone: (name: string) => `${name} didn’t finish`,
      settings: 'Your agent settings can’t be read',
      settingsHelp: 'The usual ones are used until you choose an agent again.',
      gone: 'The agent you chose came with a plugin that is off or gone. Choose another.',
      busy: 'The terminal is busy. Stop its command first.',
      pickFirst: (what: string, name: string) =>
        `Choose the ${what.toLowerCase()} ${name} should use first, in Agents.`,
      has: (name: string) => `${name} has your comments`,
      /** Before comments on Appliance itself are sent. */
      askSend: (name: string) => `Send this to ${name}?`,
      whole: (name: string) => `Below is the whole text that ${name} gets.`,
      goesTo: (name: string, company: string) =>
        `It leaves this computer: ${name} works inside the project, and sends it to ${company}.`,
      goesToBb: (project: string) =>
        `It leaves this computer: it goes to your bb project “${project}”, and the agent that bb starts there sends it to the company whose model it uses.`,
      goesToHerdr: (agent: string) =>
        `It leaves this computer: herdr gives it to ${agent}, which sends it to the company whose model it uses.`,
      /** Its command is below. */
      goesByPlugin: (plugin: string) =>
        `This agent is from the plugin “${plugin}”. The command below runs in the project’s machine with this text, and where the text goes is up to it.`,
      codes:
        'Characters that can’t be seen are shown by a code, like \\u{200d}. Where such a code was typed, its backslash is doubled.',
      changed: 'The agent’s command has changed. Read it before you send your comments.',
      andLine: (line: string) => `And this line: ${line}`,
      connectFirst: 'Connect it in Agents, then send your comments again.',
      notStarted: 'it did not start',
      terminalSays: 'the terminal says why',
      unfinished: (name: string, why: string) => `${name} did not finish: ${why}`,
      comments: (board: string) => `Comments on ${board}`,
    },

    /** The cards that every board can have. */
    cards: {
      about: 'The cards every board can have.',
      command: { title: 'Command', hint: 'Run it, see if it passed' },
      service: { title: 'Service', hint: 'Keep a server or log running' },
      preview: { title: 'Preview', hint: 'Show your project, or any page' },
      note: { title: 'Note', hint: 'Write something down' },
    },

    customize: {
      title: 'Customize',
      toolbar: 'Toolbar',
      cards: 'Cards',
      add: 'Add',
      addButton: t('Add button'),
      newButton: t('New button'),
      addCard: t('Add a card'),
      from: (plugin: string) => `From ${plugin}`,
      nothing: 'Nothing here yet.',
      edit: 'Edit',
      up: 'Move up',
      down: 'Move down',
      editButton: t('Edit button'),
      editCard: t('Edit card'),
      name: 'Title',
      run: 'Command',
      url: 'Address',
      text: 'Text',
      ask: 'Ask before running',
      addressHelp:
        'http://localhost:5173 is a server inside this project. app:journal is an app installed on this computer.',
      cookiesHelp:
        'In the page of a project’s own server, a script may not see the page’s cookies. The server gets them back as usual.',
      needsTitle: 'Give it a title.',
      needsCommand: 'Enter the command to run.',
      needsAddress: 'Enter an address starting with http:// or https://, or app: and an installed app’s name.',
    },

    comments: {
      title: 'Comments',
      count: (n: number) => counted(n, 'comment'),
      on: (count: string, part: string) => `${count} on ${part}`,
      hint: (keys: string) => `Comment (${keys})`,
      pickKeys: system === 'mac' ? '⇧⌘A' : 'Ctrl+Shift+A',
      addKeys: system === 'mac' ? '⌘ Return' : 'Ctrl+Enter',
      stopPicking: 'Stop commenting',
      press: 'Choose what to comment on',
      pressOutside: 'Choose what to comment on, outside the app’s own page',
      isOn: (press: string) => `Comment is on. ${press}.`,
      isOff: 'Comment is off.',
      all: (n: number) => t('All comments') + (n ? ` (${n})` : ''),
      review: t('Review changes'),
      isWorking: (agent: string) => `${agent} ${t('is working…')}`,
      customize: t('Customize board'),
      edit: t('Edit it yourself'),
      thisBoard: t('This board'),
      appliance: t('Appliance itself'),
      about: 'What to change',
      asks: 'What should change?',
      asksAppliance: 'What should change in Appliance?',
      onAppliance: t('Comment on Appliance'),
      toAdd: (keys: string) => `${keys} to comment`,
      add: t('Add comment'),
      resolve: 'Resolve',
      resolves: (text: string) => `Resolve: ${text}`,
      proposed: t('Proposed changes'),
      check: t('Check for changes'),
      agents: 'Agents…',
      noAgent: 'Choose an agent…',
      agent: 'Agent',
      send: 'Send',
      sendAll: (n: number) => `${t('Send all')} ${n}`,
      place: (page: string, element: string) => `On ${page}, at ${element}`,
      cardChanged: 'The card shows something else now. Copy what you wrote if you still need it.',
      notKept: 'Your comment wasn’t kept',
      wrote: (text: string) => `You wrote: “${text}”`,
      byPage: 'Written by the page',
      maybeByPage: 'May be written by the page',
      claim: t('I wrote this'),
      claims: (text: string) => `I wrote this: ${text}`,
      leftOut: (n: number) =>
        n === 1
          ? '1 comment may be written by the page. It isn’t sent until you say that you wrote it.'
          : `${n} comments may be written by the page. They aren’t sent until you say that you wrote them.`,
      none: 'Right-click a button, a card or anything else to say what should change. In a preview, right-click the page itself.',
      noneAppliance: 'Right-click any part of the window, on any page, to say what should change.',
      working: (agent: string) => `${agent} is working on it.`,
      may: 'It may change the project’s code. Changes to this board are shown to you first.',
      mayAppliance: 'It changes a copy of Appliance’s source. You review every change before it is used.',
      readsAppliance:
        'It changes a copy of Appliance’s source, for you to read. Appliance itself stays as it is, and runs none of it.',
      /** Said once. */
      how: 'Right-click any part of Appliance, outside an app’s own page, to say what should change.',
      nothing: 'Nothing would change.',
      read: 'Read the commands: buttons and cards run them.',
      use: t('Use this board'),
      noBoard: 'No new board. Agents edit code directly.',
      newBoard: (name: string) => `There is a new board for “${name}” to look at.`,
      badBoard: 'The new board can’t be used',
      badBoardNext: 'Send your comments again to get another.',
      inUse: 'The new board is in use',
      /** What a comment is on. */
      parts: {
        window: 'The window',
        windowButtons: 'The window’s buttons',
        sidebar: 'The sidebar',
        newProject: 'New Project',
        agents: 'The Agents page',
        home: 'Home',
        installed: 'Installed',
        app: 'An app’s page',
        settings: 'Settings',
        customize: 'The Customize panel',
        comments: 'Comments',
        start: 'The start page',
        review: 'The review page',
        cards: 'How cards look',
        toolbarLook: 'How the toolbar looks',
        terminal: 'The terminal',
        board: 'The board',
        toolbar: 'The toolbar',
        button: (title: string) => `Button “${title}”`,
        page: (title: string) => `The page in “${title}”`,
        card: (title: string) => `Card “${title}”`,
      },
    },

    plugins: {
      about: 'Change Appliance itself: add pages, commands and a status line, or replace the sidebar and boards.',
      /** Where one can't have code. */
      aboutPlain: 'Add buttons and cards for your projects, and agents.',
      plain: 'Appliance was opened without plugins, so none of their code is running.',
      loading: 'Looking for your plugins…',
      empty: 'No plugins yet',
      emptyHelp: 'Those you add below are kept here.',
      who: t('Who draws what'),
      whoLabel: (part: string) => `Who draws: ${part}`,
      parts: { sidebar: 'Sidebar list', board: 'Boards' },
      on: 'On',
      use: (name: string) => `Use ${name}`,
      cantUse: (why: string) => `It can’t be used: ${why}`,
      show: t('Show contents'),
      hide: t('Hide contents'),
      contents: (open: boolean, name: string) => `${open ? 'Hide' : 'Show'} contents of ${name}`,
      /** All that it adds, one line each. */
      button: (name: string, run: string, asks: boolean) => `Button “${name}”: ${run}${asks ? ' (asks first)' : ''}`,
      card: (name: string, kind: string, source: string) => `Card “${name}”: ${kind}${source ? `, ${source}` : ''}`,
      agent: (name: string, run: string) => `Agent “${name}”: ${run}`,
      /** How much of each. */
      summary: (code: boolean, buttons: number, cards: number, agents: number) =>
        [
          ...(code ? ['Changes this window'] : []),
          ...(buttons ? [counted(buttons, 'button')] : []),
          ...(cards ? [counted(cards, 'card')] : []),
          ...(agents ? [counted(agents, 'agent')] : []),
        ].join(', '),
      agentAbout: 'Works inside the project, where it can run any command.',
      edit: 'Edit',
      reload: 'Reload',
      add: 'Add',
      replace: 'Replace',
      back: 'Back',
      addOne: t('Add a plugin'),
      notAdded: (why: string) => `This can’t be added: ${why}`,
      make: 'Make your own. It starts with a page, a status line and a command, for you to change.',
      newName: 'New plugin',
      newExample: 'Its name',
      doMake: 'Make…',
      needsName: 'give it a name with some letters or numbers',
      taken: (id: string) => `there is a plugin “${id}” already`,
      folderHelp: (also: boolean) => `${also ? 'Or add' : 'Add'} one from a folder with a plugin.json in it.`,
      noFolder: 'Adding one from a folder works only in the desktop app. Here you can make one, or paste it.',
      folder: 'Folder',
      folderExample: '/path/to/plugin',
      reviewFolder: t('Review folder…'),
      paste: 'Or paste a plugin.json. One without code only adds buttons, cards and agents.',
      openSettings: 'Open Settings',
      waits: 'It has code, so it isn’t used. To use it, turn on changes to Appliance itself in Settings.',
      codeOff: 'To use plugins with code, turn on changes to Appliance itself in Settings.',
      pastePlain: (also: boolean) => `${also ? 'Or paste' : 'Paste'} a plugin.json.`,
      fromBoard: 'Start from a board',
      fromBoardPick: 'Start from a board…',
      text: 'Plugin',
      review: 'Review…',
      ask: (replace: boolean, name: string) => `${replace ? 'Replace' : 'Add'} “${name}”?`,
      access:
        'Read the commands. They have full access to the project you use them in. On a shared machine, that includes the other projects there.',
      accessCode:
        'Read the code. It runs as part of Appliance, with all your access to this computer. Add it only if you trust the author.',
      again: ' This takes the place of the one you have. Boards that use it stay as they are.',
      cantRead: 'Your plugins can’t be read',
      ended: 'Appliance turned this off, as it closed while this was starting. Turn it on to try it again.',
      turnedOff: (names: string[]) => `Turned off, as Appliance closed while it was starting: ${names.join(', ')}`,
      askRemove: (name: string) => `Remove “${name}”?`,
      askRemoveHelp:
        'What it changed in Appliance is undone, and what it kept is deleted. Buttons and cards it put on your boards stay and keep working.',
      gone: 'This page came with a plugin that is off or gone.',
      notDrawn: 'This page could not be drawn. See Plugins for the reason.',
      noStart: (why: string) => `It did not start: ${why}`,
      noStop: (why: string) => `It did not stop cleanly: ${why}`,
      noDraw: (why: string) => `It could not draw: ${why}`,
      commandFailed: (title: string, why: string) => `“${title}” failed: ${why}`,
      commandDidNot: (title: string) => `“${title}” failed`,
      noExport: 'main.ts has no default export to start it with',
      badId: (id: string) => `“${id}” is not an id: use lower case letters, numbers and dashes`,
      usedId: (id: string) => `the id “${id}” is used twice`,
      noPart: (part: string) => `there is no part “${part}”`,
    },

    /** In a browser. What it is connected to is Appliance on the computer, which may be another one. */
    remote: {
      joining: 'Connecting to Appliance…',
      leaving: 'Going to the sign-in page…',
      waiting: 'Allow this browser on your computer',
      waitingHelp: 'Appliance is asking there. Allow it only if it shows this code:',
      code: (code: string) => `Code: ${[...code].join(' ')}`,
      lost: 'Appliance can’t be reached',
      lostHelp: 'It may be closed on your computer. This page keeps trying.',
      browser: t('This browser'),
      until: (time: string) => `Signed in until ${time}, or until nothing was done here for 30 minutes.`,
      signOut: t('Sign out'),
      permissions: 'What it may do is shown and changed in Appliance on your computer.',
      onComputer: 'Everything else is only in Appliance on your computer.',
      endsUnused: 'Nothing was done here for a while. You will be signed out in a few minutes.',
      endsLast: 'You will be signed out in a few minutes and can sign in again.',
      stay: t('Stay signed in'),
      opened: (name: string) => `${name} is ready`,
      openedHelp: 'It opens in a new tab.',
      open: (name: string) => `${t('Open')} ${name}`,
      goOn: 'Go on in Appliance on your computer',
      /** Why there is nothing here until the person does something. `again`: the button for that, if it can help. */
      over: {
        'signed-out': { title: 'You are signed out', help: 'Sign in to go on.', again: t('Sign in') },
        ended: {
          title: 'This browser was disconnected',
          help: 'Appliance on your computer ended it. Sign in, and it asks there again.',
          again: t('Sign in'),
        },
        expired: { title: 'You were signed out', help: 'You signed in a while ago.', again: t('Sign in') },
        idle: { title: 'You were signed out', help: 'Nothing was done here for a while.', again: t('Sign in') },
        refused: {
          title: 'This browser was not allowed',
          help: 'Someone chose Cancel in Appliance on your computer.',
          again: t('Ask again'),
        },
        'no-answer': {
          title: 'Nobody answered on your computer',
          help: 'Appliance asked there whether to let this browser in. Ask again when you are at your computer.',
          again: t('Ask again'),
        },
        'other-account': {
          title: 'That is another account',
          help: 'Sign in with the account Appliance uses on your computer.',
          again: t('Use another account'),
        },
        elsewhere: {
          title: 'Appliance is open in another tab',
          help: 'Only one tab can use it at a time.',
          again: t('Use here'),
        },
        'open-from-app': {
          title: 'Open this page from Appliance',
          help: 'On your computer, open Appliance, go to Settings and choose Open in Browser.',
        },
        'new-key': {
          title: 'Another program was in this browser',
          help: 'Appliance removed it. Close other tabs at this address, then open this page from Appliance on your computer again and sign in.',
        },
        stale: { title: 'Appliance was updated', help: 'Reload this page to go on.', again: 'Reload' },
        off: {
          title: 'Appliance can’t be used from a browser now',
          help: 'That is turned off. Turn it on in Appliance’s Settings on your computer.',
          again: t('Try again'),
        },
        'try-later': {
          title: 'You can’t be let in right now',
          help: 'The sign-in may not have worked, or too many browsers are in use. Try again in a few minutes.',
          again: t('Try again'),
        },
        'not-signed-in': {
          title: 'You didn’t sign in',
          help: 'Appliance has to know it is you.',
          again: t('Sign in'),
        },
        'no-key': {
          title: 'This browser can’t be used',
          help: 'It can’t keep what Appliance knows it by. If this is a private window, use another one.',
        },
      },
      /** All that a browser gets that does not say what it asks for, as those from before 2023 do. */
      tooOld: 'This browser is too old for Appliance. Update it, or use another one.',
      /** On the computer, after another program left something in the browser at Appliance’s address. */
      stray: {
        title: 'Another program was in your browser',
        help: (browser: string) =>
          `It had left something in ${browser} where Appliance’s page is. Appliance removed it. Every browser has to sign in again, and you are asked again whether to allow it.`,
      },
      /** Why something has to be done at the computer. */
      asks: {
        publisher: 'Nobody vouches for who made this app. Only someone at your computer can decide to install it.',
        needs: 'This app asks for something that only someone at your computer can allow.',
        unvouched: 'Nobody vouches now for who made this app. Only someone at your computer can decide to open it.',
      },
      oddVersion: 'This version can’t be installed from a browser.',
      /** What went wrong, written to follow a colon. */
      codes: {
        'not-allowed': 'that can’t be done from a browser',
        'bad-request': 'this page and Appliance don’t understand each other. Reload the page',
        'stale-catalogue': 'the list of apps is too old, or couldn’t be verified',
        'not-listed': 'the Catalogue doesn’t have this version any more',
        changed: 'the app changed while you were looking at it',
        'not-installed': 'the app isn’t installed any more',
        ambiguous: 'another app has the same name. Only Appliance on your computer can tell them apart',
        'no-page': 'it has no page to show',
        busy: 'something else is being installed, opened or stopped. Try again in a moment',
        unavailable: 'part of Appliance is missing on your computer',
        unreachable: 'your computer couldn’t reach the Catalogue',
        'too-many': 'too much is going on at once. Try again in a moment',
        unknown: 'the connection was lost, so it isn’t known whether it was done',
        failed: 'it didn’t work on your computer',
      },
    },
  };
}

export type Words = ReturnType<typeof wordsFor>;
export const words = wordsFor(systemOf(navigator.platform));
