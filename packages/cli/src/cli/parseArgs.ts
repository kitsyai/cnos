export interface CommandOptions {
  root?: string;
  user?: boolean;
  workspace?: string;
  profile?: string;
  globalRoot?: string;
  cacheTtlSeconds?: number;
  json?: boolean;
  help?: boolean;
  verbose?: boolean;
  usePrivate?: boolean;
  cliArgs: string[];
}

export interface ParsedCommand {
  command: string;
  args: string[];
  options: CommandOptions;
  passthrough: string[];
}

const OPTION_KEYS = {
  '--root': 'root',
  '--workspace': 'workspace',
  '--profile': 'profile',
  '--global-root': 'globalRoot',
  '--cache-ttl': 'cacheTtlSeconds',
} as const;

const COMMAND_OPTION_KEYS_WITH_VALUE = new Set([
  '--format',
  '--framework',
  '--prefix',
  '--mode',
  '--scan',
  '--target',
  '--to',
  '--provider',
  '--passphrase',
  '--vault',
  '--package-root',
  '--inherit',
  '--as',
  '--set',
  '--debounce',
  '--expr',
  '--extends',
  '--workspaces',
  '--host',
  '--port',
  '--api-port',
  '--env',
  '--yaml',
  '--toml',
  '--config',
  '--type',
  '--default',
  '--enum',
  '--pattern',
  '--summary',
  '--description',
  '--example',
  '--used-by',
  '--deprecation-message',
  '--document',
  '--schema',
  '--store',
  '--server',
  '--revision',
  '--expect-generation',
  '--actor',
  '--reason',
  '--idempotency-key',
  '--to-revision',
  '--to-generation',
  '--bearer-token',
]);
const COMMAND_FLAG_KEYS = new Set([
  '--use-private',
  '--private',
  '--incog',
  '--anonymous',
  '--flatten',
  '--public',
  '--local',
  '--remote',
  '--ref',
  '--no-passphrase',
  '--stdin',
  '--reveal',
  '--auth',
  '--all',
  '--store-keychain',
  '--watch',
  '--dry-run',
  '--apply',
  '--rewrite',
  '--signal',
  '--derive',
  '--materialize',
  '--source-only',
  '--allow-secret',
  '--fix-secret-env-mappings',
  '--required',
  '--optional',
  '--deprecated',
  '--clear-default',
  '--clear-enum',
  '--clear-pattern',
  '--clear-summary',
  '--clear-description',
  '--clear-examples',
  '--clear-used-by',
  '--clear-deprecated',
  '--clear-deprecation-message',
  '--fill-missing',
  '--review-all',
]);
type ConfigOptionKey = (typeof OPTION_KEYS)[keyof typeof OPTION_KEYS];

function normalizeCommand(argv: string[]): string[] {
  const [command = 'doctor', ...rest] = argv;
  const resource = rest[0];
  const remaining = rest.slice(1);
  const dottedNamespace = resource?.includes('.')
    ? {
        namespace: resource.slice(0, resource.indexOf('.')),
        path: resource.slice(resource.indexOf('.') + 1),
      }
    : undefined;
  const normalizedVerb =
    command === 'remove' || command === 'delete'
      ? 'delete'
      : command === 'create' || command === 'add'
        ? 'set'
        : command === 'set' || command === 'get'
          ? command
          : undefined;

  if ((command === 'set' || command === 'get') && (resource === 'value' || resource === 'secret')) {
    return [resource, command, ...remaining];
  }

  if (
    normalizedVerb &&
    dottedNamespace &&
    dottedNamespace.namespace &&
    dottedNamespace.path
  ) {
    return [dottedNamespace.namespace, normalizedVerb, dottedNamespace.path, ...remaining];
  }

  if ((command === 'create' || command === 'add') && resource === 'profile') {
    return ['profile', 'create', ...remaining];
  }

  if ((command === 'create' || command === 'add') && resource === 'vault') {
    return ['vault', 'create', ...remaining];
  }

  if ((command === 'delete' || command === 'remove') && resource === 'profile') {
    return ['profile', 'delete', ...remaining];
  }

  if ((command === 'delete' || command === 'remove') && resource === 'vault') {
    return ['vault', 'remove', ...remaining];
  }

  if (command === 'auth' && resource === 'vault') {
    return ['vault', 'auth', ...remaining];
  }

  if (command === 'logout' && resource === 'vault') {
    return ['vault', 'logout', ...remaining];
  }

  if (command === 'list' && resource === 'profile') {
    return ['profile', 'list', ...remaining];
  }

  if (command === 'list' && resource === 'vault') {
    return ['vault', 'list', ...remaining];
  }

  if ((command === 'create' || command === 'add') && resource === 'secret') {
    return ['secret', 'set', ...remaining];
  }

  if ((command === 'delete' || command === 'remove') && resource === 'secret') {
    return ['secret', 'delete', ...remaining];
  }

  if (command === 'list' && resource === 'secret') {
    return ['secret', 'list', ...remaining];
  }

  if ((command === 'create' || command === 'add') && resource === 'value') {
    return ['value', 'set', ...remaining];
  }

  if ((command === 'delete' || command === 'remove') && resource === 'value') {
    return ['value', 'delete', ...remaining];
  }

  if (
    normalizedVerb &&
    resource &&
    !['profile', 'vault', 'secret', 'value'].includes(resource)
  ) {
    return [resource, normalizedVerb, ...remaining];
  }

  if (command === 'list' && resource === 'value') {
    return ['value', 'list', ...remaining];
  }

  return [command, ...rest];
}

function setOption(
  options: Omit<CommandOptions, 'cliArgs'>,
  key: ConfigOptionKey,
  value: string,
): void {
  if (key === 'cacheTtlSeconds') {
    const parsed = Number(value);

    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new Error(`Invalid value for --cache-ttl: ${value}`);
    }

    options.cacheTtlSeconds = parsed;
    return;
  }

  options[key] = value as never;
}

export function parseArgs(argv: string[]): ParsedCommand {
  if (argv[0] === '--help' || argv[0] === '-h') {
    return {
      command: 'help',
      args: [],
      options: {
        cliArgs: [],
      },
      passthrough: [],
    };
  }

  if (argv[0] === '--version' || argv[0] === '-v') {
    return {
      command: 'version',
      args: [],
      options: {
        cliArgs: [],
      },
      passthrough: [],
    };
  }

  const normalizedArgv = normalizeCommand(argv);
  const [command = 'doctor', ...rest] = normalizedArgv;
  const options: Omit<CommandOptions, 'cliArgs'> = {};
  const args: string[] = [];
  const cliArgs: string[] = [];
  const passthrough: string[] = [];
  let passthroughMode = false;

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];

    if (!token) {
      continue;
    }

    if (token === '--') {
      passthroughMode = true;
      continue;
    }

    if (passthroughMode) {
      passthrough.push(token);
      continue;
    }

    if (command === 'onboard' && token === '--json') {
      const nextValue = rest[index + 1];

      if (nextValue && !nextValue.startsWith('--')) {
        cliArgs.push(token, nextValue);
        index += 1;
        continue;
      }
    }

    if (token === '--json') {
      options.json = true;
      continue;
    }

    if (token === '--verbose') {
      options.verbose = true;
      continue;
    }

    if (token === '--help' || token === '-h') {
      options.help = true;
      continue;
    }

    if (token === '--user') {
      options.user = true;
      continue;
    }

    if (token === '--use-private') {
      options.usePrivate = true;
      continue;
    }

    const optionKey = Object.keys(OPTION_KEYS).find(
      (candidate) => token === candidate || token.startsWith(`${candidate}=`),
    ) as keyof typeof OPTION_KEYS | undefined;

    if (optionKey) {
      const inlineValue = token.includes('=') ? token.slice(token.indexOf('=') + 1) : undefined;
      const nextValue = inlineValue ?? rest[index + 1];

      if (!nextValue) {
        throw new Error(`Missing value for ${optionKey}`);
      }

      setOption(options, OPTION_KEYS[optionKey], nextValue);

      if (!inlineValue) {
        index += 1;
      }

      continue;
    }

    if (token.startsWith('--')) {
      cliArgs.push(token);

      const rawKey = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;

      if (!token.includes('=') && COMMAND_OPTION_KEYS_WITH_VALUE.has(rawKey)) {
        const nextValue = rest[index + 1];

        if (!nextValue || nextValue.startsWith('--')) {
          throw new Error(`Missing value for ${rawKey}`);
        }

        cliArgs.push(nextValue);
        index += 1;
        continue;
      }

      if (COMMAND_FLAG_KEYS.has(rawKey)) {
        continue;
      }

      continue;
    }

    args.push(token);
  }

  return {
    command,
    args,
    options: {
      ...options,
      cliArgs,
    },
    passthrough,
  };
}
