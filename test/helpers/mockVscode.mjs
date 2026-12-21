import Module from 'module';
import * as path from 'path';

class MockEventEmitter {
  constructor() {
    this._listeners = new Set();
    this.event = (listener) => {
      this._listeners.add(listener);
      return {
        dispose: () => {
          this._listeners.delete(listener);
        },
      };
    };
  }

  fire(data) {
    for (const listener of [...this._listeners]) {
      listener(data);
    }
  }

  dispose() {
    this._listeners.clear();
  }
}

class MockUri {
  constructor({ scheme, authority = '', path: uriPath = '', query = '', fragment = '' }) {
    this.scheme = scheme;
    this.authority = authority;
    this.path = uriPath;
    this.query = query;
    this.fragment = fragment;
  }

  get fsPath() {
    return this.path;
  }

  toString(skipEncoding = false) {
    const auth = this.authority
      ? `//${skipEncoding ? this.authority : encodeURIComponent(this.authority)}`
      : this.scheme === 'file'
        ? '//'
        : '';
    const encodedPath = skipEncoding
      ? this.path
      : this.path
          .split('/')
          .map((seg) => encodeURIComponent(seg))
          .join('/');
    return `${this.scheme}:${auth}${encodedPath}`;
  }

  static file(fsPath) {
    const normalized = path.resolve(fsPath).replace(/\\/g, '/');
    return new MockUri({
      scheme: 'file',
      authority: '',
      path: normalized.startsWith('/') ? normalized : `/${normalized}`,
    });
  }

  static from(components) {
    return new MockUri({
      scheme: components.scheme,
      authority: components.authority ?? '',
      path: components.path ?? '',
      query: components.query ?? '',
      fragment: components.fragment ?? '',
    });
  }

  static parse(value) {
    const idx = value.indexOf('://');
    if (idx === -1) {
      return new MockUri({ scheme: 'file', path: value });
    }
    const scheme = value.slice(0, idx);
    const rest = value.slice(idx + 3);
    const slashIdx = rest.indexOf('/');
    const rawAuth = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    const rawPath = slashIdx === -1 ? '/' : rest.slice(slashIdx);
    const decodedPath =
      rawPath === '/'
        ? '/'
        : '/' +
          rawPath
            .slice(1)
            .split('/')
            .map((seg) => decodeURIComponent(seg))
            .join('/');
    return new MockUri({
      scheme,
      authority: decodeURIComponent(rawAuth),
      path: decodedPath,
    });
  }
}

class MockRelativePattern {
  constructor(base, pattern) {
    this.base = base;
    this.pattern = pattern;
  }
}

class MockThemeIcon {
  constructor(id) {
    this.id = id;
  }
}

class MockThemeColor {
  constructor(id) {
    this.id = id;
  }
}

class MockMarkdownString {
  constructor(value = '') {
    this.value = value;
  }

  appendMarkdown(str) {
    this.value += str;
    return this;
  }
}

class MockTreeItem {
  constructor(label, collapsibleState = 0) {
    this.label = label;
    this.collapsibleState = collapsibleState;
  }
}

export function createMockVscode(options = {}) {
  const workspaceRoot = options.workspaceRoot;
  const commands = new Map();
  const executedCommands = [];
  const outputChannels = [];
  const statusBarItems = [];
  const treeProviders = new Map();
  const contentProviders = new Map();
  const warnings = [];
  const infos = [];
  const errors = [];
  const quickPickCalls = [];
  const inputBoxCalls = [];
  const progressCalls = [];

  const saveEmitter = new MockEventEmitter();
  const foldersEmitter = new MockEventEmitter();
  const watchers = [];

  const handlers = {
    showWarningMessage: options.showWarningMessage ?? (async () => undefined),
    showInformationMessage: options.showInformationMessage ?? (async () => undefined),
    showErrorMessage: options.showErrorMessage ?? (async () => undefined),
    showQuickPick: options.showQuickPick ?? (async () => undefined),
    showInputBox: options.showInputBox ?? (async () => undefined),
  };

  const mockVscode = {
    EventEmitter: MockEventEmitter,
    Uri: MockUri,
    RelativePattern: MockRelativePattern,
    ThemeIcon: MockThemeIcon,
    ThemeColor: MockThemeColor,
    MarkdownString: MockMarkdownString,
    TreeItem: MockTreeItem,
    TreeItemCollapsibleState: {
      None: 0,
      Collapsed: 1,
      Expanded: 2,
    },
    StatusBarAlignment: {
      Left: 1,
      Right: 2,
    },
    ProgressLocation: {
      SourceControl: 1,
      Window: 10,
      Notification: 15,
    },
    commands: {
      registerCommand(id, callback) {
        commands.set(id, callback);
        return {
          dispose() {
            commands.delete(id);
          },
        };
      },
      async executeCommand(id, ...args) {
        executedCommands.push({ id, args });
        if (commands.has(id)) {
          return commands.get(id)(...args);
        }
        return undefined;
      },
    },
    window: {
      activeTextEditor: undefined,
      createOutputChannel(name) {
        const lines = [];
        let disposed = false;
        const channel = {
          name,
          lines,
          get disposed() {
            return disposed;
          },
          appendLine(line) {
            lines.push(line);
          },
          append(text) {
            lines.push(text);
          },
          show() {},
          hide() {},
          clear() {
            lines.length = 0;
          },
          dispose() {
            disposed = true;
          },
        };
        outputChannels.push(channel);
        return channel;
      },
      createStatusBarItem(alignment, priority) {
        let disposed = false;
        let visible = false;
        const item = {
          alignment,
          priority,
          name: '',
          text: '',
          tooltip: undefined,
          command: undefined,
          backgroundColor: undefined,
          get visible() {
            return visible;
          },
          get disposed() {
            return disposed;
          },
          show() {
            visible = true;
          },
          hide() {
            visible = false;
          },
          dispose() {
            disposed = true;
            visible = false;
          },
        };
        statusBarItems.push(item);
        return item;
      },
      registerTreeDataProvider(viewId, provider) {
        treeProviders.set(viewId, provider);
        return {
          dispose() {
            treeProviders.delete(viewId);
          },
        };
      },
      async showWarningMessage(message, ...rest) {
        warnings.push({ message, rest });
        return handlers.showWarningMessage(message, ...rest);
      },
      async showInformationMessage(message, ...rest) {
        infos.push({ message, rest });
        return handlers.showInformationMessage(message, ...rest);
      },
      async showErrorMessage(message, ...rest) {
        errors.push({ message, rest });
        return handlers.showErrorMessage(message, ...rest);
      },
      async showQuickPick(items, pickOptions) {
        quickPickCalls.push({ items, options: pickOptions });
        return handlers.showQuickPick(items, pickOptions);
      },
      async showInputBox(boxOptions) {
        inputBoxCalls.push(boxOptions);
        return handlers.showInputBox(boxOptions);
      },
      async withProgress(progressOptions, task) {
        progressCalls.push(progressOptions);
        const token = {
          isCancellationRequested: false,
          onCancellationRequested: () => ({ dispose() {} }),
        };
        const progress = {
          reports: [],
          report(value) {
            this.reports.push(value);
          },
        };
        return task(progress, token);
      },
      async showTextDocument(doc, docOptions) {
        return { document: doc, options: docOptions };
      },
    },
    workspace: {
      workspaceFolders: workspaceRoot
        ? [{ uri: MockUri.file(workspaceRoot), name: path.basename(workspaceRoot), index: 0 }]
        : [],
      onDidSaveTextDocument: saveEmitter.event,
      onDidChangeWorkspaceFolders: foldersEmitter.event,
      createFileSystemWatcher(pattern) {
        const changeEmitter = new MockEventEmitter();
        const createEmitter = new MockEventEmitter();
        const deleteEmitter = new MockEventEmitter();
        const watcher = {
          pattern,
          disposed: false,
          onDidChange: changeEmitter.event,
          onDidCreate: createEmitter.event,
          onDidDelete: deleteEmitter.event,
          fireChange: (u) => changeEmitter.fire(u),
          fireCreate: (u) => createEmitter.fire(u),
          fireDelete: (u) => deleteEmitter.fire(u),
          dispose() {
            watcher.disposed = true;
            changeEmitter.dispose();
            createEmitter.dispose();
            deleteEmitter.dispose();
          },
        };
        watchers.push(watcher);
        return watcher;
      },
      registerTextDocumentContentProvider(scheme, provider) {
        contentProviders.set(scheme, provider);
        return {
          dispose() {
            contentProviders.delete(scheme);
          },
        };
      },
      async openTextDocument(uri) {
        if (uri && contentProviders.has(uri.scheme)) {
          const provider = contentProviders.get(uri.scheme);
          const content = await provider.provideTextDocumentContent(uri, {
            isCancellationRequested: false,
          });
          return { uri, getText: () => content };
        }
        return { uri, getText: () => '' };
      },
    },
  };

  function createMockContext() {
    const stateStore = new Map();
    const secretStore = new Map();
    const subscriptions = [];
    return {
      subscriptions,
      workspaceState: {
        get(key, defaultValue) {
          return stateStore.has(key) ? stateStore.get(key) : defaultValue;
        },
        async update(key, value) {
          if (value === undefined) {
            stateStore.delete(key);
          } else {
            stateStore.set(key, value);
          }
        },
        keys() {
          return Array.from(stateStore.keys());
        },
        _store: stateStore,
      },
      secrets: {
        async get(key) {
          return secretStore.get(key);
        },
        async store(key, value) {
          secretStore.set(key, value);
        },
        async delete(key) {
          secretStore.delete(key);
        },
        onDidChange: new MockEventEmitter().event,
        _store: secretStore,
      },
    };
  }

  return {
    vscode: mockVscode,
    commands,
    executedCommands,
    outputChannels,
    statusBarItems,
    treeProviders,
    contentProviders,
    warnings,
    infos,
    errors,
    quickPickCalls,
    inputBoxCalls,
    progressCalls,
    watchers,
    handlers,
    fireDidSave(doc) {
      saveEmitter.fire(doc);
    },
    createMockContext,
  };
}

/**
 * Installs a mock `vscode` module into Node's CJS loader for the duration of a callback
 * or until the returned restore function is called.
 */
export function installMockVscode(mockVscode) {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'vscode') {
      return mockVscode;
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  return () => {
    Module._load = originalLoad;
  };
}
