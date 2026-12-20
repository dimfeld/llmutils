import { afterEach, test, describe, expect, vi } from 'vitest';
import {
  timConfigSchema,
  getDefaultConfig,
  isMediaHostConfigured,
  getMediaHostUploadConfig,
} from './configSchema.js';
import {
  RESERVED_TIM_ENVIRONMENT_VARIABLES,
  TIM_ENVIRONMENT_CONTEXT_DEFINITIONS,
} from './environment.js';

describe('configSchema', () => {
  describe('timPath', () => {
    test('accepts a non-empty executable path without applying a default', () => {
      const result = timConfigSchema.parse({ timPath: '  /branch-build/tim  ' });

      expect(result.timPath).toBe('/branch-build/tim');
      expect(timConfigSchema.parse({}).timPath).toBeUndefined();
    });

    test('rejects an empty executable path', () => {
      expect(() => timConfigSchema.parse({ timPath: '   ' })).toThrow();
    });
  });

  describe('experimental configuration', () => {
    test('accepts an optional agentMessaging boolean without applying a default', () => {
      expect(timConfigSchema.parse({}).experimental).toBeUndefined();
      expect(timConfigSchema.parse({ experimental: {} }).experimental).toEqual({});
      expect(
        timConfigSchema.parse({ experimental: { agentMessaging: true } }).experimental
      ).toEqual({ agentMessaging: true });
      expect(
        timConfigSchema.parse({ experimental: { agentMessaging: false } }).experimental
      ).toEqual({ agentMessaging: false });
    });

    test('rejects invalid values and unknown nested properties', () => {
      for (const value of ['true', 1, null, [], {}]) {
        expect(() => timConfigSchema.parse({ experimental: { agentMessaging: value } })).toThrow();
      }

      expect(() => timConfigSchema.parse({ experimental: { unknownFeature: true } })).toThrow();
    });

    test('accepts an optional implementerTests boolean without a default', () => {
      expect(timConfigSchema.parse({}).experimental).toBeUndefined();
      expect(
        timConfigSchema.parse({ experimental: { implementerTests: true } }).experimental
      ).toEqual({
        implementerTests: true,
      });
      expect(() => timConfigSchema.parse({ experimental: { implementerTests: 'true' } })).toThrow();
    });
  });

  describe('prStacking', () => {
    test.each([true, false])('accepts autoStack=%s', (autoStack: boolean): void => {
      expect(timConfigSchema.parse({ prStacking: { autoStack } }).prStacking).toEqual({
        autoStack,
      });
    });

    test('accepts executor and model without enabling the phase', () => {
      expect(
        timConfigSchema.parse({
          prStacking: { executor: 'codex-cli', model: 'gpt-6.2-sol' },
        }).prStacking
      ).toEqual({ executor: 'codex-cli', model: 'gpt-6.2-sol' });
    });

    test('accepts a positive integer changed-line threshold', () => {
      expect(timConfigSchema.parse({ prStacking: { minChangedLines: 500 } }).prStacking).toEqual({
        minChangedLines: 500,
      });
    });

    test('rejects non-positive and fractional changed-line thresholds', () => {
      for (const minChangedLines of [0, -1, 1.5]) {
        expect(() => timConfigSchema.parse({ prStacking: { minChangedLines } })).toThrow();
      }
    });
  });

  describe('chat', () => {
    test('accepts executor and model choices without applying a default', () => {
      const result = timConfigSchema.parse({
        chat: [
          { executor: 'claude-code', model: 'claude-opus-4.6' },
          { executor: 'codex-cli', model: 'gpt-6-luna:high' },
        ],
      });

      expect(result.chat).toEqual([
        { executor: 'claude-code', model: 'claude-opus-4.6' },
        { executor: 'codex-cli', model: 'gpt-6-luna:high' },
      ]);
      expect(timConfigSchema.parse({}).chat).toBeUndefined();
    });

    test('rejects duplicate executor and model choices', () => {
      expect(() =>
        timConfigSchema.parse({
          chat: [
            { executor: 'codex-cli', model: 'gpt-6-luna:high' },
            { executor: 'codex-cli', model: 'gpt-6-luna:high' },
          ],
        })
      ).toThrow();
    });
  });

  describe('mediaHost', () => {
    const originalApiKey = process.env.MEDIA_HOST_API_KEY;

    afterEach(() => {
      if (originalApiKey === undefined) {
        delete process.env.MEDIA_HOST_API_KEY;
      } else {
        process.env.MEDIA_HOST_API_KEY = originalApiKey;
      }
    });

    test('accepts media host base URL without applying a default', () => {
      const result = timConfigSchema.parse({
        mediaHost: {
          baseUrl: 'http://127.0.0.1:8125',
        },
      });

      expect(result.mediaHost).toEqual({ baseUrl: 'http://127.0.0.1:8125' });
      expect(timConfigSchema.parse({}).mediaHost).toBeUndefined();
    });

    test('rejects malformed media host base URL', () => {
      expect(() =>
        timConfigSchema.parse({
          mediaHost: {
            baseUrl: 'not a url',
          },
        })
      ).toThrow();
    });

    test('rejects non-origin-only base URLs: path-prefixed, query, fragment, credentials, non-http(s) scheme', () => {
      const rejectedUrls = [
        'http://host/prefix',
        'http://host/?x=1',
        'http://host/#a',
        'http://user:pass@host',
        'ftp://host',
      ];
      for (const baseUrl of rejectedUrls) {
        expect(
          () => timConfigSchema.parse({ mediaHost: { baseUrl } }),
          `should reject ${baseUrl}`
        ).toThrow();
      }
    });

    test('accepts origin-only base URLs (bare hostname, IP+port, trailing slash)', () => {
      const acceptedUrls = [
        'http://127.0.0.1:8125',
        'https://media.example.com',
        'https://media.example.com/',
      ];
      for (const baseUrl of acceptedUrls) {
        expect(
          () => timConfigSchema.parse({ mediaHost: { baseUrl } }),
          `should accept ${baseUrl}`
        ).not.toThrow();
      }
    });

    test('requires both base URL and MEDIA_HOST_API_KEY to be configured', () => {
      delete process.env.MEDIA_HOST_API_KEY;
      expect(isMediaHostConfigured(null)).toBe(false);
      expect(isMediaHostConfigured(undefined)).toBe(false);
      expect(isMediaHostConfigured({})).toBe(false);
      expect(isMediaHostConfigured({ mediaHost: { baseUrl: 'http://127.0.0.1:8125' } })).toBe(
        false
      );

      process.env.MEDIA_HOST_API_KEY = 'secret';
      expect(isMediaHostConfigured({})).toBe(false);
      expect(isMediaHostConfigured({ mediaHost: { baseUrl: '' } })).toBe(false);
      expect(isMediaHostConfigured({ mediaHost: { baseUrl: 'not a url' } })).toBe(false);
      expect(isMediaHostConfigured({ mediaHost: { baseUrl: 'http://127.0.0.1:8125' } })).toBe(true);
      expect(getMediaHostUploadConfig({ mediaHost: { baseUrl: 'http://127.0.0.1:8125' } })).toEqual(
        {
          baseUrl: 'http://127.0.0.1:8125',
          apiKey: 'secret',
        }
      );

      process.env.MEDIA_HOST_API_KEY = '   ';
      expect(isMediaHostConfigured({ mediaHost: { baseUrl: 'http://127.0.0.1:8125' } })).toBe(
        false
      );
      expect(getMediaHostUploadConfig({ mediaHost: { baseUrl: 'http://127.0.0.1:8125' } })).toBe(
        null
      );
    });

    test('isMediaHostConfigured returns false for non-origin-only base URLs even with API key set', () => {
      process.env.MEDIA_HOST_API_KEY = 'secret';
      const invalidUrls = [
        'http://host/prefix',
        'http://host/?x=1',
        'http://host/#a',
        'ftp://host',
      ];
      for (const baseUrl of invalidUrls) {
        expect(
          isMediaHostConfigured({ mediaHost: { baseUrl } }),
          `should be false for ${baseUrl}`
        ).toBe(false);
      }

      expect(isMediaHostConfigured({ mediaHost: { baseUrl: 'http://127.0.0.1:8125' } })).toBe(true);
    });
  });

  describe('environment configuration', () => {
    test('accepts string shorthand and object entries without applying defaults', () => {
      const result = timConfigSchema.parse({
        environment: {
          DATABASE_NAME: 'app_{{ workspaceId ?? planId ?? "main" }}',
          TIM_DATABASE_NAME: 'app_{{ workspaceId ?? planId ?? "main" }}',
          TIM_DATABASE_URL: {
            value: 'postgres://localhost/{{ workspaceId ?? planId ?? "main" }}',
            precedence: 'override-dotenv',
          },
          TIM_APP_MODE: {
            value: 'development',
          },
        },
      });

      expect(result.environment).toEqual({
        DATABASE_NAME: 'app_{{ workspaceId ?? planId ?? "main" }}',
        TIM_DATABASE_NAME: 'app_{{ workspaceId ?? planId ?? "main" }}',
        TIM_DATABASE_URL: {
          value: 'postgres://localhost/{{ workspaceId ?? planId ?? "main" }}',
          precedence: 'override-dotenv',
        },
        TIM_APP_MODE: {
          value: 'development',
        },
      });
    });

    test('does not add an environment default in the zod schema', () => {
      const result = timConfigSchema.parse({});
      expect(result.environment).toBeUndefined();
    });

    test('rejects invalid environment keys', () => {
      expect(() =>
        timConfigSchema.parse({
          environment: {
            'DATABASE-NAME': 'bad',
          },
        })
      ).toThrow();

      expect(() =>
        timConfigSchema.parse({
          environment: {
            tim_DATABASE_NAME: 'bad',
          },
        })
      ).toThrow();

      expect(() =>
        timConfigSchema.parse({
          environment: {
            '1DATABASE_NAME': 'bad',
          },
        })
      ).toThrow();
    });

    test('rejects reserved built-in environment keys', () => {
      for (const reservedName of RESERVED_TIM_ENVIRONMENT_VARIABLES) {
        expect(() =>
          timConfigSchema.parse({
            environment: {
              [reservedName]: 'bad',
            },
          })
        ).toThrow();
      }
    });

    test('rejects non-string environment values and invalid precedence', () => {
      expect(() =>
        timConfigSchema.parse({
          environment: {
            TIM_DATABASE_NAME: 123,
          },
        })
      ).toThrow();

      expect(() =>
        timConfigSchema.parse({
          environment: {
            TIM_DATABASE_NAME: {
              value: 'db',
              precedence: 'always',
            },
          },
        })
      ).toThrow();

      expect(() =>
        timConfigSchema.parse({
          environment: {
            TIM_DATABASE_NAME: {
              value: 'db',
              description: 'not supported',
            },
          },
        })
      ).toThrow();
    });

    test('keeps reserved built-ins in parity with template placeholders', () => {
      expect(Object.entries(TIM_ENVIRONMENT_CONTEXT_DEFINITIONS)).toEqual([
        ['workspaceId', 'TIM_WORKSPACE_ID'],
        ['workspaceName', 'TIM_WORKSPACE_NAME'],
        ['workspacePath', 'TIM_WORKSPACE_PATH'],
        ['repoPath', 'TIM_REPO_PATH'],
        ['planId', 'TIM_PLAN_ID'],
        ['planUuid', 'TIM_PLAN_UUID'],
        ['planFilePath', 'TIM_PLAN_FILE_PATH'],
        ['branch', 'TIM_BRANCH'],
      ]);
      expect(new Set(RESERVED_TIM_ENVIRONMENT_VARIABLES).size).toBe(
        RESERVED_TIM_ENVIRONMENT_VARIABLES.length
      );
    });

    test('allows non-reserved TIM_ process-control variables', () => {
      const result = timConfigSchema.parse({
        environment: {
          TIM_EXECUTOR_MARKER: 'enabled',
        },
      });

      expect(result.environment?.TIM_EXECUTOR_MARKER).toBe('enabled');
    });
  });

  describe('slack workspace configuration', () => {
    test('accepts optional daily digest schedule configuration without applying defaults', () => {
      const result = timConfigSchema.parse({
        slack: {
          workspaces: {
            work: {
              token: '${SLACK_WORK_TOKEN}',
              reviewNotifier: {
                enabled: true,
              },
              dailyDigest: {
                enabled: true,
                time: '09:30',
                timezone: 'America/Los_Angeles',
                staleAfterHours: 36,
                weekdays: ['monday', 'wednesday', 'friday'],
              },
            },
          },
        },
      });

      expect(result.slack?.workspaces?.work).toEqual({
        token: '${SLACK_WORK_TOKEN}',
        reviewNotifier: {
          enabled: true,
        },
        dailyDigest: {
          enabled: true,
          time: '09:30',
          timezone: 'America/Los_Angeles',
          staleAfterHours: 36,
          weekdays: ['monday', 'wednesday', 'friday'],
        },
      });
    });

    test('does not add daily digest defaults in the zod schema', () => {
      const result = timConfigSchema.parse({
        slack: {
          workspaces: {
            work: {
              token: '${SLACK_WORK_TOKEN}',
            },
          },
        },
      });

      expect(result.slack?.workspaces?.work?.dailyDigest).toBeUndefined();
    });

    test('does not add daily digest enabled defaults in the zod schema', () => {
      const result = timConfigSchema.parse({
        slack: {
          workspaces: {
            work: {
              token: '${SLACK_WORK_TOKEN}',
              dailyDigest: {
                time: '09:30',
              },
            },
          },
        },
      });

      expect(result.slack?.workspaces?.work?.dailyDigest?.enabled).toBeUndefined();
    });

    test('does not add review notifier defaults in the zod schema', () => {
      const result = timConfigSchema.parse({
        slack: {
          workspaces: {
            work: {
              token: '${SLACK_WORK_TOKEN}',
            },
          },
        },
      });

      expect(result.slack?.workspaces?.work?.reviewNotifier).toBeUndefined();
    });

    test('rejects unknown fields in review notifier configuration', () => {
      expect(() =>
        timConfigSchema.parse({
          slack: {
            workspaces: {
              work: {
                reviewNotifier: {
                  enabled: true,
                  unexpected: true,
                },
              },
            },
          },
        })
      ).toThrow();
    });

    test('rejects unknown fields in daily digest configuration', () => {
      expect(() =>
        timConfigSchema.parse({
          slack: {
            workspaces: {
              work: {
                dailyDigest: {
                  time: '09:30',
                  unexpected: true,
                },
              },
            },
          },
        })
      ).toThrow();
    });

    test('requires daily digest staleAfterHours to be positive', () => {
      for (const staleAfterHours of [0, -1]) {
        expect(() =>
          timConfigSchema.parse({
            slack: {
              workspaces: {
                work: {
                  dailyDigest: {
                    staleAfterHours,
                  },
                },
              },
            },
          })
        ).toThrow();
      }
    });

    test('requires daily digest weekdays to be known and non-empty', () => {
      expect(() =>
        timConfigSchema.parse({
          slack: {
            workspaces: {
              work: {
                dailyDigest: { weekdays: [] },
              },
            },
          },
        })
      ).toThrow();

      expect(() =>
        timConfigSchema.parse({
          slack: {
            workspaces: {
              work: {
                dailyDigest: { weekdays: ['monday', 'funday'] },
              },
            },
          },
        })
      ).toThrow();
    });

    test('rejects a malformed daily digest time', () => {
      for (const time of ['24:00', '12:60', '9:00', '12:5', '', '1230', 'aa:bb']) {
        expect(() =>
          timConfigSchema.parse({
            slack: {
              workspaces: {
                work: {
                  dailyDigest: { time },
                },
              },
            },
          })
        ).toThrow();
      }
    });

    test('accepts valid daily digest times', () => {
      for (const time of ['00:00', '23:59', '09:05']) {
        const result = timConfigSchema.parse({
          slack: {
            workspaces: {
              work: {
                dailyDigest: { time },
              },
            },
          },
        });
        expect(result.slack?.workspaces?.work?.dailyDigest?.time).toBe(time);
      }
    });

    test('validates GitHub webhook side-effect cutoff timestamps', () => {
      const result = timConfigSchema.parse({
        githubWebhooks: {
          ignoreSideEffectsBefore: '2026-01-01T12:00:00.000Z',
        },
      });
      expect(result.githubWebhooks?.ignoreSideEffectsBefore).toBe('2026-01-01T12:00:00.000Z');

      expect(() =>
        timConfigSchema.parse({
          githubWebhooks: {
            ignoreSideEffectsBefore: 'not-a-date',
          },
        })
      ).toThrow();
    });

    test('rejects an invalid IANA timezone', () => {
      expect(() =>
        timConfigSchema.parse({
          slack: {
            workspaces: {
              work: {
                dailyDigest: { timezone: 'Not/AZone' },
              },
            },
          },
        })
      ).toThrow();
    });

    test('accepts a valid IANA timezone', () => {
      const result = timConfigSchema.parse({
        slack: {
          workspaces: {
            work: {
              dailyDigest: { timezone: 'America/New_York' },
            },
          },
        },
      });
      expect(result.slack?.workspaces?.work?.dailyDigest?.timezone).toBe('America/New_York');
    });
  });

  describe('issueTracker field', () => {
    test('should accept "github" value', () => {
      const config = {
        issueTracker: 'github' as const,
      };

      const result = timConfigSchema.parse(config);
      expect(result.issueTracker).toBe('github');
    });

    test('should accept "linear" value', () => {
      const config = {
        issueTracker: 'linear' as const,
      };

      const result = timConfigSchema.parse(config);
      expect(result.issueTracker).toBe('linear');
    });

    test('should be undefined when not specified', () => {
      const config = {};

      const result = timConfigSchema.parse(config);
      expect(result.issueTracker).toBeUndefined();
    });

    test('should reject invalid values', () => {
      const config = {
        issueTracker: 'invalid',
      };

      expect(() => timConfigSchema.parse(config)).toThrow();
    });

    test('should reject non-string values', () => {
      const config = {
        issueTracker: 123,
      };

      expect(() => timConfigSchema.parse(config)).toThrow();
    });

    test('should reject null value', () => {
      const config = {
        issueTracker: null,
      };

      expect(() => timConfigSchema.parse(config)).toThrow();
    });
  });

  describe('inbox configuration', () => {
    test('accepts pull request settings without applying defaults', () => {
      const result = timConfigSchema.parse({
        inbox: {
          prs: {
            enabled: false,
            ignoreUsers: ['dependabot[bot]', 'reviewer'],
          },
        },
      });

      expect(result.inbox).toEqual({
        prs: {
          enabled: false,
          ignoreUsers: ['dependabot[bot]', 'reviewer'],
        },
      });
    });

    test('rejects unknown keys inside inbox and inbox.prs', () => {
      expect(() =>
        timConfigSchema.parse({
          inbox: {
            unknown: true,
          },
        })
      ).toThrow();

      expect(() =>
        timConfigSchema.parse({
          inbox: {
            prs: {
              unknown: true,
            },
          },
        })
      ).toThrow();
    });

    test('does not inject inbox or pull request defaults', () => {
      expect(timConfigSchema.parse({}).inbox).toBeUndefined();

      const emptyInbox = timConfigSchema.parse({ inbox: {} });
      expect(emptyInbox.inbox).toEqual({});
      expect(emptyInbox.inbox?.prs).toBeUndefined();

      const emptyPrs = timConfigSchema.parse({ inbox: { prs: {} } });
      expect(emptyPrs.inbox?.prs).toEqual({});
      expect(emptyPrs.inbox?.prs?.enabled).toBeUndefined();
      expect(emptyPrs.inbox?.prs?.ignoreUsers).toBeUndefined();
    });
  });

  describe('tags configuration', () => {
    test('accepts allowed tags array', () => {
      const config = {
        tags: {
          allowed: ['frontend', 'backend', 'urgent'],
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.tags?.allowed).toEqual(['frontend', 'backend', 'urgent']);
    });

    test('makes tags field optional', () => {
      const result = timConfigSchema.parse({});
      expect(result.tags).toBeUndefined();
    });

    test('rejects non-string entries in allowed list', () => {
      const config = {
        tags: {
          allowed: ['frontend', 123],
        },
      };

      expect(() => timConfigSchema.parse(config)).toThrow();
    });
  });

  describe('headless configuration', () => {
    test('accepts headless url', () => {
      const config = {
        headless: {
          url: 'ws://localhost:8123/tim-agent',
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.headless?.url).toBe('ws://localhost:8123/tim-agent');
    });

    test('accepts a listen address and a token, and applies no defaults', () => {
      const headless = { listenAddress: '0.0.0.0', token: 'secret-token' };
      expect(timConfigSchema.parse({ headless }).headless).toEqual(headless);
      expect(timConfigSchema.parse({ headless: {} }).headless).toEqual({});
    });

    test.each(['listenAddress', 'token'])('rejects a blank headless %s', (key) => {
      expect(() => timConfigSchema.parse({ headless: { [key]: ' ' } })).toThrow();
    });

    test('makes headless field optional', () => {
      const result = timConfigSchema.parse({});
      expect(result.headless).toBeUndefined();
    });

    test('accepts positive session retention limits without applying schema defaults', () => {
      const result = timConfigSchema.parse({
        headless: {
          sessionRetention: {
            maxInactiveSessions: 50,
            maxInactiveBytes: 8 * 1024 * 1024,
          },
        },
      });

      expect(result.headless?.sessionRetention).toEqual({
        maxInactiveSessions: 50,
        maxInactiveBytes: 8 * 1024 * 1024,
      });
      expect(timConfigSchema.parse({ headless: { sessionRetention: {} } })).toEqual({
        headless: { sessionRetention: {} },
      });
    });

    test('rejects invalid session retention limits', () => {
      expect(() =>
        timConfigSchema.parse({
          headless: { sessionRetention: { maxInactiveSessions: 0 } },
        })
      ).toThrow();
      expect(() =>
        timConfigSchema.parse({
          headless: { sessionRetention: { maxInactiveBytes: 1.5 } },
        })
      ).toThrow();
    });

    test('rejects unknown fields within headless due to strict', () => {
      const config = {
        headless: {
          url: 'ws://localhost:8123/tim-agent',
          unknownField: 'invalid',
        },
      };

      expect(() => timConfigSchema.parse(config)).toThrow();
    });
  });

  describe('sync configuration', () => {
    test('accepts missing sync section', () => {
      const result = timConfigSchema.parse({});
      expect(result.sync).toBeUndefined();
    });

    test('accepts valid sync configs for each role', () => {
      expect(
        timConfigSchema.parse({
          sync: {
            role: 'main',
            nodeId: 'main-node',
            serverHost: '0.0.0.0',
            serverPort: 8124,
            requireSecureTransport: true,
          },
        }).sync?.role
      ).toBe('main');

      expect(
        timConfigSchema.parse({
          sync: {
            role: 'persistent',
            nodeId: 'laptop',
            mainUrl: 'http://localhost:8123',
            nodeTokenEnv: 'TIM_SYNC_TOKEN',
          },
        }).sync?.role
      ).toBe('persistent');

      expect(
        timConfigSchema.parse({
          sync: { role: 'ephemeral', nodeId: 'worker' },
        }).sync?.role
      ).toBe('ephemeral');
    });

    test('rejects nodeToken and nodeTokenEnv together', () => {
      expect(() =>
        timConfigSchema.parse({
          sync: {
            role: 'persistent',
            nodeToken: 'plain',
            nodeTokenEnv: 'TIM_SYNC_TOKEN',
          },
        })
      ).toThrow();
    });

    test('rejects allowedNodes when role is not main', () => {
      expect(() =>
        timConfigSchema.parse({
          sync: {
            role: 'persistent',
            mainUrl: 'http://main.local',
            nodeToken: 'tok',
            allowedNodes: [{ nodeId: 'node-a', tokenHash: 'a'.repeat(64) }],
          },
        })
      ).toThrow();

      expect(() =>
        timConfigSchema.parse({
          sync: {
            role: 'ephemeral',
            allowedNodes: [{ nodeId: 'node-a', tokenHash: 'a'.repeat(64) }],
          },
        })
      ).toThrow();
    });

    test('rejects main-node server bind fields when role is not main', () => {
      expect(() =>
        timConfigSchema.parse({
          sync: {
            role: 'persistent',
            mainUrl: 'http://main.local',
            nodeToken: 'tok',
            serverHost: '0.0.0.0',
          },
        })
      ).toThrow();

      expect(() =>
        timConfigSchema.parse({
          sync: {
            role: 'ephemeral',
            serverPort: 8124,
          },
        })
      ).toThrow();
    });

    test('rejects duplicate nodeId in allowedNodes', () => {
      expect(() =>
        timConfigSchema.parse({
          sync: {
            role: 'main',
            allowedNodes: [
              { nodeId: 'node-a', tokenHash: 'a'.repeat(64) },
              { nodeId: 'node-a', tokenEnv: 'OTHER_TOKEN' },
            ],
          },
        })
      ).toThrow();
    });

    test('rejects allowedNodes entries without exactly one token source', () => {
      expect(() =>
        timConfigSchema.parse({
          sync: {
            role: 'main',
            allowedNodes: [{ nodeId: 'node-a' }],
          },
        })
      ).toThrow();

      expect(() =>
        timConfigSchema.parse({
          sync: {
            role: 'main',
            allowedNodes: [
              {
                nodeId: 'node-a',
                tokenHash: 'a'.repeat(64),
                tokenEnv: 'TIM_NODE_A_TOKEN',
              },
            ],
          },
        })
      ).toThrow();
    });
  });

  describe('lifecycle configuration', () => {
    test('accepts string and null lifecycle env values', () => {
      const result = timConfigSchema.parse({
        lifecycle: {
          env: {
            DATABASE_URL: 'postgres://localhost/app',
            REMOVE_ME: null,
          },
        },
      });

      expect(result.lifecycle?.env).toEqual({
        DATABASE_URL: 'postgres://localhost/app',
        REMOVE_ME: null,
      });
    });

    test('rejects invalid lifecycle env names and values', () => {
      expect(() => timConfigSchema.parse({ lifecycle: { env: { lowercase: 'value' } } })).toThrow();
      expect(() => timConfigSchema.parse({ lifecycle: { env: { VALID_NAME: 42 } } })).toThrow();
    });

    test('accepts lifecycle commands with onlyWorkspaceType', () => {
      const config = {
        lifecycle: {
          commands: [
            {
              title: 'docker',
              command: 'docker compose up -d',
              shutdown: 'docker compose down',
              onlyWorkspaceType: 'auto' as const,
            },
          ],
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.lifecycle?.commands?.[0]?.onlyWorkspaceType).toBe('auto');
    });

    test('accepts a shutdown-only lifecycle command without a startup command', () => {
      const config = {
        lifecycle: {
          commands: [
            {
              title: 'cleanup',
              shutdown: 'docker compose down',
            },
          ],
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.lifecycle?.commands?.[0]?.command).toBeUndefined();
      expect(result.lifecycle?.commands?.[0]?.shutdown).toBe('docker compose down');
    });

    test('rejects a lifecycle command with neither command nor shutdown', () => {
      expect(() =>
        timConfigSchema.parse({
          lifecycle: {
            commands: [{ title: 'empty' }],
          },
        })
      ).toThrow();
    });

    test('rejects a daemon-mode lifecycle command without a command', () => {
      expect(() =>
        timConfigSchema.parse({
          lifecycle: {
            commands: [{ title: 'daemon', mode: 'daemon', shutdown: 'stop' }],
          },
        })
      ).toThrow();
    });

    test('accepts lifecycle commands with runIn contexts', () => {
      const config = {
        lifecycle: {
          commands: [
            {
              title: 'pnpm install',
              command: 'pnpm install',
              runIn: ['agent'],
            },
          ],
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.lifecycle?.commands?.[0]?.runIn).toEqual(['agent']);
    });

    test('accepts review as a lifecycle command context', () => {
      const config = {
        lifecycle: {
          commands: [
            {
              title: 'review prep',
              command: 'pnpm install',
              runIn: ['review'],
            },
          ],
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.lifecycle?.commands?.[0]?.runIn).toEqual(['review']);
    });

    test('accepts proof as a lifecycle command context', () => {
      const config = {
        lifecycle: {
          commands: [
            {
              title: 'proof prep',
              command: 'pnpm install',
              runIn: ['proof'],
            },
          ],
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.lifecycle?.commands?.[0]?.runIn).toEqual(['proof']);
    });

    test('accepts pr-fix as a lifecycle command context', () => {
      const config = {
        lifecycle: {
          commands: [
            {
              title: 'PR fix prep',
              command: 'pnpm install',
              runIn: ['pr-fix'],
            },
          ],
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.lifecycle?.commands?.[0]?.runIn).toEqual(['pr-fix']);
    });

    test('accepts ci-fix as a lifecycle command context', () => {
      const config = {
        lifecycle: {
          commands: [
            {
              title: 'CI fix prep',
              command: 'pnpm install',
              runIn: ['ci-fix'],
            },
          ],
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.lifecycle?.commands?.[0]?.runIn).toEqual(['ci-fix']);
    });

    test('accepts shell as a lifecycle command context', () => {
      const config = {
        lifecycle: {
          commands: [
            {
              title: 'shell prep',
              command: 'pnpm install',
              runIn: ['shell'],
            },
          ],
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.lifecycle?.commands?.[0]?.runIn).toEqual(['shell']);
    });

    test('accepts autoreview as a lifecycle command context', () => {
      const config = {
        lifecycle: {
          commands: [
            {
              title: 'autoreview prep',
              command: 'pnpm install',
              runIn: ['autoreview'],
            },
          ],
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.lifecycle?.commands?.[0]?.runIn).toEqual(['autoreview']);
    });

    test('rejects invalid runIn contexts', () => {
      expect(() =>
        timConfigSchema.parse({
          lifecycle: {
            commands: [
              {
                title: 'pnpm install',
                command: 'pnpm install',
                runIn: ['invalid'],
              },
            ],
          },
        })
      ).toThrow();
    });
  });

  describe('subprocessMonitor configuration', () => {
    test('accepts string, string array, and regex matchers', () => {
      const result = timConfigSchema.parse({
        subprocessMonitor: {
          pollIntervalSeconds: 2,
          rules: [
            {
              match: 'pnpm test',
              timeoutSeconds: 600,
              description: 'tests',
            },
            {
              match: ['vitest run', { regex: String.raw`bun\s+run\s+test`, flags: 'i' }],
              timeoutSeconds: 300,
            },
          ],
        },
      });

      expect(result.subprocessMonitor?.pollIntervalSeconds).toBe(2);
      expect(result.subprocessMonitor?.rules).toHaveLength(2);
      expect(result.subprocessMonitor?.rules?.[1]?.match).toEqual([
        'vitest run',
        { regex: String.raw`bun\s+run\s+test`, flags: 'i' },
      ]);
    });

    test('is optional and does not apply zod defaults', () => {
      const result = timConfigSchema.parse({});
      expect(result.subprocessMonitor).toBeUndefined();
    });

    test('rejects invalid rules', () => {
      expect(() =>
        timConfigSchema.parse({
          subprocessMonitor: {
            rules: [{ match: 'pnpm test', timeoutSeconds: 0 }],
          },
        })
      ).toThrow();
    });

    test('rejects empty string matcher', () => {
      expect(() =>
        timConfigSchema.parse({
          subprocessMonitor: {
            rules: [{ match: '', timeoutSeconds: 60 }],
          },
        })
      ).toThrow();
    });

    test('rejects empty regex matcher', () => {
      expect(() =>
        timConfigSchema.parse({
          subprocessMonitor: {
            rules: [{ match: { regex: '' }, timeoutSeconds: 60 }],
          },
        })
      ).toThrow();
    });
  });

  describe('updateDocs.mode', () => {
    test('accepts all valid modes', () => {
      for (const mode of [
        'never',
        'after-iteration',
        'after-completion',
        'after-review',
        'manual',
      ] as const) {
        const result = timConfigSchema.parse({
          updateDocs: { mode },
        });
        expect(result.updateDocs?.mode).toBe(mode);
      }
    });

    test('rejects invalid mode values', () => {
      expect(() => timConfigSchema.parse({ updateDocs: { mode: 'invalid' } })).toThrow();
    });

    test('accepts applyLessons boolean', () => {
      const result = timConfigSchema.parse({
        updateDocs: { applyLessons: true },
      });
      expect(result.updateDocs?.applyLessons).toBe(true);
    });

    test('mode is optional', () => {
      const result = timConfigSchema.parse({ updateDocs: {} });
      expect(result.updateDocs?.mode).toBeUndefined();
    });
  });

  describe('getDefaultConfig', () => {
    test('should include issueTracker with default value "github"', () => {
      const defaultConfig = getDefaultConfig();

      expect(defaultConfig).toHaveProperty('issueTracker');
      expect(defaultConfig.issueTracker).toBe('github');
    });

    test('should include prCreation with default draft value true', () => {
      const defaultConfig = getDefaultConfig();

      expect(defaultConfig).toHaveProperty('prCreation');
      expect(defaultConfig.prCreation).toEqual({ draft: true });
    });

    test('should return a valid configuration according to schema', () => {
      const defaultConfig = getDefaultConfig();

      // Should not throw when validating against schema
      expect(() => timConfigSchema.parse(defaultConfig)).not.toThrow();

      const validatedConfig = timConfigSchema.parse(defaultConfig);
      expect(validatedConfig.issueTracker).toBe('github');
      expect(validatedConfig.prCreation?.draft).toBe(true); // Explicitly set in getDefaultConfig()
    });
  });

  describe('artifactRetentionDays', () => {
    test('is optional and does not apply zod defaults', () => {
      const result = timConfigSchema.parse({});
      expect(result.artifactRetentionDays).toBeUndefined();
    });

    test('accepts non-negative integer day counts', () => {
      const result = timConfigSchema.parse({ artifactRetentionDays: 14 });
      expect(result.artifactRetentionDays).toBe(14);
    });
  });

  describe('workspaceCreation cloneMethod', () => {
    test('accepts cow as the platform-neutral copy-on-write clone method', () => {
      const result = timConfigSchema.parse({
        workspaceCreation: {
          cloneMethod: 'cow',
          sourceDirectory: '.',
        },
      });

      expect(result.workspaceCreation?.cloneMethod).toBe('cow');
    });
  });

  describe('schema validation with issueTracker and other fields', () => {
    test('should validate complete config with issueTracker', () => {
      const config = {
        issueTracker: 'linear' as const,
        postApplyCommands: [
          {
            title: 'Test Command',
            command: 'echo test',
          },
        ],
        defaultExecutor: 'claude-code',
      };

      const result = timConfigSchema.parse(config);
      expect(result.issueTracker).toBe('linear');
      expect(result.postApplyCommands).toHaveLength(1);
      expect(result.defaultExecutor).toBe('claude-code');
    });

    test('should validate issueTracker with case sensitivity', () => {
      const invalidConfig = {
        issueTracker: 'GitHub', // Wrong case
      };

      expect(() => timConfigSchema.parse(invalidConfig)).toThrow();
    });

    test('should validate issueTracker with empty string', () => {
      const invalidConfig = {
        issueTracker: '',
      };

      expect(() => timConfigSchema.parse(invalidConfig)).toThrow();
    });

    test('should validate issueTracker with undefined explicitly set', () => {
      const config = {
        issueTracker: undefined,
      };

      const result = timConfigSchema.parse(config);
      expect(result.issueTracker).toBeUndefined();
    });
  });

  describe('prCreation field', () => {
    test('should accept valid prCreation configuration with all fields', () => {
      const config = {
        prCreation: {
          draft: false,
          titlePrefix: '[Feature] ',
          autoCreatePr: 'always' as const,
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.prCreation?.draft).toBe(false);
      expect(result.prCreation?.titlePrefix).toBe('[Feature] ');
      expect(result.prCreation?.autoCreatePr).toBe('always');
    });

    test('should accept partial prCreation configuration with only draft', () => {
      const config = {
        prCreation: {
          draft: true,
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.prCreation?.draft).toBe(true);
      expect(result.prCreation?.titlePrefix).toBeUndefined();
      expect(result.prCreation?.autoCreatePr).toBeUndefined();
    });

    test('should accept partial prCreation configuration with only titlePrefix', () => {
      const config = {
        prCreation: {
          titlePrefix: '[WIP] ',
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.prCreation?.draft).toBeUndefined(); // No default in schema; applied at use-site
      expect(result.prCreation?.titlePrefix).toBe('[WIP] ');
      expect(result.prCreation?.autoCreatePr).toBeUndefined();
    });

    test('should accept valid autoCreatePr enum values', () => {
      for (const value of ['never', 'done', 'needs_review', 'always'] as const) {
        const config = {
          prCreation: {
            autoCreatePr: value,
          },
        };

        const result = timConfigSchema.parse(config);
        expect(result.prCreation?.autoCreatePr).toBe(value);
      }
    });

    test('should reject invalid autoCreatePr values', () => {
      const config = {
        prCreation: {
          autoCreatePr: 'sometimes',
        },
      };

      expect(() => timConfigSchema.parse(config)).toThrow();
    });

    test('should make autoCreatePr optional', () => {
      const config = {
        prCreation: {
          draft: false,
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.prCreation?.autoCreatePr).toBeUndefined();
    });

    test('should make prCreation field optional', () => {
      const config = {
        issueTracker: 'github' as const,
      };

      const result = timConfigSchema.parse(config);
      expect(result.prCreation).toBeUndefined();
    });

    test('should leave draft undefined when not specified in config', () => {
      const config = {
        prCreation: {
          titlePrefix: 'Test: ',
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.prCreation?.draft).toBeUndefined(); // Default applied at use-site
    });

    test('should leave draft undefined when prCreation exists but draft is undefined', () => {
      const config = {
        prCreation: {
          draft: undefined,
          titlePrefix: 'Test: ',
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.prCreation?.draft).toBeUndefined(); // Default applied at use-site
    });

    test('should preserve explicitly set draft false value', () => {
      const config = {
        prCreation: {
          draft: false,
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.prCreation?.draft).toBe(false);
    });

    test('should reject non-boolean values for draft', () => {
      const invalidConfigs = [
        {
          prCreation: {
            draft: 'true',
          },
        },
        {
          prCreation: {
            draft: 1,
          },
        },
        {
          prCreation: {
            draft: null,
          },
        },
      ];

      for (const invalidConfig of invalidConfigs) {
        expect(() => timConfigSchema.parse(invalidConfig)).toThrow();
      }
    });

    test('should reject non-string values for titlePrefix', () => {
      const invalidConfigs = [
        {
          prCreation: {
            titlePrefix: 123,
          },
        },
        {
          prCreation: {
            titlePrefix: true,
          },
        },
        {
          prCreation: {
            titlePrefix: null,
          },
        },
      ];

      for (const invalidConfig of invalidConfigs) {
        expect(() => timConfigSchema.parse(invalidConfig)).toThrow();
      }
    });

    test('should accept empty titlePrefix string', () => {
      const config = {
        prCreation: {
          titlePrefix: '',
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.prCreation?.titlePrefix).toBe('');
      expect(result.prCreation?.draft).toBeUndefined(); // Default applied at use-site
    });

    test('should accept titlePrefix with special characters', () => {
      const config = {
        prCreation: {
          titlePrefix: '[🚀] Feature: ',
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.prCreation?.titlePrefix).toBe('[🚀] Feature: ');
    });

    test('should accept empty prCreation object', () => {
      const config = {
        prCreation: {},
      };

      const result = timConfigSchema.parse(config);
      expect(result.prCreation).toBeDefined();
      expect(result.prCreation?.draft).toBeUndefined(); // Default applied at use-site
      expect(result.prCreation?.titlePrefix).toBeUndefined();
      expect(result.prCreation?.autoCreatePr).toBeUndefined();
    });

    test('should reject unknown fields within prCreation due to strict', () => {
      const config = {
        prCreation: {
          draft: true,
          titlePrefix: 'Test: ',
          unknownField: 'invalid',
        },
      };

      expect(() => timConfigSchema.parse(config)).toThrow();
    });

    test('should work correctly alongside other configuration fields', () => {
      const config = {
        issueTracker: 'linear' as const,
        defaultExecutor: 'claude-code',
        prCreation: {
          draft: false,
          titlePrefix: '[Feature] ',
        },
        review: {
          focusAreas: ['security'],
          outputFormat: 'json' as const,
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.issueTracker).toBe('linear');
      expect(result.defaultExecutor).toBe('claude-code');
      expect(result.prCreation?.draft).toBe(false);
      expect(result.prCreation?.titlePrefix).toBe('[Feature] ');
      expect(result.review?.focusAreas).toEqual(['security']);
      expect(result.review?.outputFormat).toBe('json');
    });
  });

  describe('developmentWorkflow field', () => {
    test('should accept "pr-based" value', () => {
      const config = {
        developmentWorkflow: 'pr-based' as const,
      };

      const result = timConfigSchema.parse(config);
      expect(result.developmentWorkflow).toBe('pr-based');
    });

    test('should accept "trunk-based" value', () => {
      const config = {
        developmentWorkflow: 'trunk-based' as const,
      };

      const result = timConfigSchema.parse(config);
      expect(result.developmentWorkflow).toBe('trunk-based');
    });

    test('should accept "squash-rebase" value', () => {
      const config = { developmentWorkflow: 'squash-rebase' as const };

      const result = timConfigSchema.parse(config);
      expect(result.developmentWorkflow).toBe('squash-rebase');
    });

    test('should reject invalid developmentWorkflow values', () => {
      const config = {
        developmentWorkflow: 'hybrid',
      };

      expect(() => timConfigSchema.parse(config)).toThrow();
    });

    test('should make developmentWorkflow optional', () => {
      const result = timConfigSchema.parse({});
      expect(result.developmentWorkflow).toBeUndefined();
    });
  });

  describe('agents field', () => {
    test('should accept valid agent configurations with all three agents', () => {
      const config = {
        agents: {
          implementer: { instructions: './instructions/implementer.md' },
          tester: { instructions: './instructions/tester.md' },
          reviewer: { instructions: './instructions/reviewer.md' },
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.agents?.implementer?.instructions).toBe('./instructions/implementer.md');
      expect(result.agents?.tester?.instructions).toBe('./instructions/tester.md');
      expect(result.agents?.reviewer?.instructions).toBe('./instructions/reviewer.md');
    });

    test('should accept partial configurations with only some agents', () => {
      const config = {
        agents: {
          implementer: { instructions: './implementer.md' },
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.agents?.implementer?.instructions).toBe('./implementer.md');
      expect(result.agents?.tester).toBeUndefined();
      expect(result.agents?.reviewer).toBeUndefined();
    });

    test('should accept agents with missing instructions field', () => {
      const config = {
        agents: {
          implementer: {},
          tester: { instructions: './tester.md' },
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.agents?.implementer?.instructions).toBeUndefined();
      expect(result.agents?.tester?.instructions).toBe('./tester.md');
    });

    test('should reject invalid field names within agents', () => {
      const config = {
        agents: {
          invalid_agent: { instructions: './test.md' },
        },
      };

      expect(() => timConfigSchema.parse(config)).toThrow();
    });

    test('should ensure the field is optional', () => {
      const config = {
        issueTracker: 'github' as const,
      };

      const result = timConfigSchema.parse(config);
      expect(result.agents).toBeUndefined();
    });

    test('should reject non-string instructions values', () => {
      const config = {
        agents: {
          implementer: { instructions: 123 },
        },
      };

      expect(() => timConfigSchema.parse(config)).toThrow();
    });

    test('should accept empty agents object', () => {
      const config = {
        agents: {},
      };

      const result = timConfigSchema.parse(config);
      expect(result.agents).toBeDefined();
      expect(Object.keys(result.agents)).toHaveLength(0);
    });

    test('should work with other configuration fields', () => {
      const config = {
        issueTracker: 'linear' as const,
        defaultExecutor: 'claude-code',
        agents: {
          implementer: { instructions: './implementer.md' },
          reviewer: { instructions: './reviewer.md' },
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.issueTracker).toBe('linear');
      expect(result.defaultExecutor).toBe('claude-code');
      expect(result.agents?.implementer?.instructions).toBe('./implementer.md');
      expect(result.agents?.reviewer?.instructions).toBe('./reviewer.md');
    });
  });

  describe('review field', () => {
    test('should accept valid review configuration with all fields', () => {
      const config = {
        review: {
          defaultExecutor: 'claude-code' as const,
          focusAreas: ['security', 'performance', 'testing'],
          outputFormat: 'markdown' as const,
          saveLocation: './reviews',
          customInstructionsPath: './review-instructions.md',
          excludePatterns: ['*.test.ts', 'node_modules/**'],
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.review?.defaultExecutor).toBe('claude-code');
      expect(result.review?.focusAreas).toEqual(['security', 'performance', 'testing']);
      expect(result.review?.outputFormat).toBe('markdown');
      expect(result.review?.saveLocation).toBe('./reviews');
      expect(result.review?.customInstructionsPath).toBe('./review-instructions.md');
      expect(result.review?.excludePatterns).toEqual(['*.test.ts', 'node_modules/**']);
    });

    test('should accept partial review configuration', () => {
      const config = {
        review: {
          focusAreas: ['security'],
          outputFormat: 'json' as const,
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.review?.focusAreas).toEqual(['security']);
      expect(result.review?.outputFormat).toBe('json');
      expect(result.review?.saveLocation).toBeUndefined();
      expect(result.review?.customInstructionsPath).toBeUndefined();
      expect(result.review?.excludePatterns).toBeUndefined();
    });

    test('should accept empty review configuration', () => {
      const config = {
        review: {},
      };

      const result = timConfigSchema.parse(config);
      expect(result.review).toBeDefined();
      expect(Object.keys(result.review)).toHaveLength(0);
    });

    test('should make review field optional', () => {
      const config = {
        issueTracker: 'github' as const,
      };

      const result = timConfigSchema.parse(config);
      expect(result.review).toBeUndefined();
    });

    test('should validate outputFormat enum values', () => {
      const validFormats = ['json', 'markdown', 'terminal'];

      for (const format of validFormats) {
        const config = {
          review: {
            outputFormat: format,
          },
        };

        expect(() => timConfigSchema.parse(config)).not.toThrow();
        const result = timConfigSchema.parse(config);
        expect(result.review?.outputFormat).toBe(format);
      }

      // Test invalid format
      const invalidConfig = {
        review: {
          outputFormat: 'invalid',
        },
      };

      expect(() => timConfigSchema.parse(invalidConfig)).toThrow();
    });

    test('should validate review defaultExecutor enum values', () => {
      const validExecutors = ['claude-code', 'codex-cli', 'both'];

      for (const executor of validExecutors) {
        const config = {
          review: {
            defaultExecutor: executor,
          },
        };

        expect(() => timConfigSchema.parse(config)).not.toThrow();
        const result = timConfigSchema.parse(config);
        expect(result.review?.defaultExecutor).toBe(executor);
      }

      const invalidConfig = {
        review: {
          defaultExecutor: 'invalid-executor',
        },
      };

      expect(() => timConfigSchema.parse(invalidConfig)).toThrow();
    });

    test('should validate focusAreas as array of strings', () => {
      const config = {
        review: {
          focusAreas: ['security', 'performance'],
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.review?.focusAreas).toEqual(['security', 'performance']);

      // Test invalid focusAreas type
      const invalidConfig = {
        review: {
          focusAreas: 'security',
        },
      };

      expect(() => timConfigSchema.parse(invalidConfig)).toThrow();
    });

    test('should validate file paths as strings', () => {
      const config = {
        review: {
          saveLocation: '/path/to/reviews',
          customInstructionsPath: '/path/to/instructions.md',
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.review?.saveLocation).toBe('/path/to/reviews');
      expect(result.review?.customInstructionsPath).toBe('/path/to/instructions.md');

      // Test invalid path types
      const invalidConfigs = [
        {
          review: {
            saveLocation: 123,
          },
        },
        {
          review: {
            customInstructionsPath: true,
          },
        },
      ];

      for (const invalidConfig of invalidConfigs) {
        expect(() => timConfigSchema.parse(invalidConfig)).toThrow();
      }
    });

    test('should validate excludePatterns as array of strings', () => {
      const config = {
        review: {
          excludePatterns: ['*.test.ts', '**/*.spec.js', 'node_modules/**'],
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.review?.excludePatterns).toEqual([
        '*.test.ts',
        '**/*.spec.js',
        'node_modules/**',
      ]);

      // Test invalid excludePatterns types
      const invalidConfigs = [
        {
          review: {
            excludePatterns: '*.test.ts',
          },
        },
        {
          review: {
            excludePatterns: [123, '*.test.ts'],
          },
        },
      ];

      for (const invalidConfig of invalidConfigs) {
        expect(() => timConfigSchema.parse(invalidConfig)).toThrow();
      }
    });

    test('should work with other configuration fields', () => {
      const config = {
        issueTracker: 'linear' as const,
        defaultExecutor: 'claude-code',
        review: {
          focusAreas: ['security'],
          outputFormat: 'terminal' as const,
        },
        agents: {
          implementer: { instructions: './implementer.md' },
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.issueTracker).toBe('linear');
      expect(result.defaultExecutor).toBe('claude-code');
      expect(result.review?.focusAreas).toEqual(['security']);
      expect(result.review?.outputFormat).toBe('terminal');
      expect(result.agents?.implementer?.instructions).toBe('./implementer.md');
    });

    test('should reject unknown fields in review configuration', () => {
      const config = {
        review: {
          focusAreas: ['security'],
          unknownField: 'invalid',
        },
      };

      expect(() => timConfigSchema.parse(config)).toThrow();
    });

    test('should handle empty arrays correctly', () => {
      const config = {
        review: {
          focusAreas: [],
          excludePatterns: [],
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.review?.focusAreas).toEqual([]);
      expect(result.review?.excludePatterns).toEqual([]);
    });

    test('should accept review guide model configuration with both executors', () => {
      const config = {
        reviewGuide: {
          model: {
            claude: 'sonnet',
            codex: 'gpt-5.5',
          },
        },
      };

      const result = timConfigSchema.parse(config);
      expect(result.reviewGuide?.model?.claude).toBe('sonnet');
      expect(result.reviewGuide?.model?.codex).toBe('gpt-5.5');
    });

    test('should accept partial review guide model configuration', () => {
      const configClaude = {
        reviewGuide: {
          model: {
            claude: 'opus',
          },
        },
      };

      const configCodex = {
        reviewGuide: {
          model: {
            codex: 'o3',
          },
        },
      };

      const resultClaude = timConfigSchema.parse(configClaude);
      expect(resultClaude.reviewGuide?.model?.claude).toBe('opus');
      expect(resultClaude.reviewGuide?.model?.codex).toBeUndefined();

      const resultCodex = timConfigSchema.parse(configCodex);
      expect(resultCodex.reviewGuide?.model?.codex).toBe('o3');
      expect(resultCodex.reviewGuide?.model?.claude).toBeUndefined();
    });

    test('should accept separate guide and issue model configurations', () => {
      const result = timConfigSchema.parse({
        reviewGuide: {
          guideModel: { codex: 'gpt-6.2-sol:high' },
          issuesModel: { codex: 'gpt-6-terra:medium' },
        },
      });

      expect(result.reviewGuide?.guideModel?.codex).toBe('gpt-6.2-sol:high');
      expect(result.reviewGuide?.issuesModel?.codex).toBe('gpt-6-terra:medium');
    });

    test('should accept a separate structural review model configuration', () => {
      const result = timConfigSchema.parse({
        reviewGuide: {
          issuesModel: { codex: 'gpt-6-terra:medium' },
          structuralModel: { codex: 'gpt-6-codex:high' },
        },
      });

      expect(result.reviewGuide?.structuralModel?.codex).toBe('gpt-6-codex:high');
    });

    test('should accept a regular review structural model configuration', () => {
      const result = timConfigSchema.parse({
        review: { structuralModel: { codex: 'gpt-6-codex:high' } },
      });

      expect(result.review?.structuralModel?.codex).toBe('gpt-6-codex:high');
    });

    test('should accept review guide comments instructions', () => {
      const config = {
        reviewGuideComments: {
          executor: 'codex-cli',
          model: { codex: 'gpt-6-terra' },
          modelProvider: 'custom-provider',
          instructions: 'Mention migration risk before UI changes when both are present in the PR.',
        },
      };

      const result = timConfigSchema.parse(config);

      expect(result.reviewGuideComments?.modelProvider).toBe('custom-provider');
      expect(result.reviewGuideComments?.instructions).toBe(
        'Mention migration risk before UI changes when both are present in the PR.'
      );
    });

    test('rejects an empty review guide comment provider', () => {
      expect(() =>
        timConfigSchema.parse({ reviewGuideComments: { modelProvider: '  ' } })
      ).toThrow();
    });

    test('should reject unknown fields in review guide model configuration', () => {
      const config = {
        reviewGuide: {
          model: {
            claude: 'sonnet',
            unknownField: 'invalid',
          },
        },
      };

      expect(() => timConfigSchema.parse(config)).toThrow();
    });
  });

  describe('orchestrator and subagent executor config fields', () => {
    test('accepts defaultOrchestrator as optional string', () => {
      const config = { defaultOrchestrator: 'claude-code' };
      const result = timConfigSchema.parse(config);
      expect(result.defaultOrchestrator).toBe('claude-code');
    });

    test('accepts generate.executor with valid executor values', () => {
      for (const value of ['claude-code', 'codex-cli'] as const) {
        const result = timConfigSchema.parse({ generate: { executor: value } });
        expect(result.generate?.executor).toBe(value);
      }
    });

    test('accepts a non-empty Linear child issue label for generate', () => {
      const result = timConfigSchema.parse({
        generate: { linearChildIssueLabel: ' subplan ' },
      });

      expect(result.generate?.linearChildIssueLabel).toBe('subplan');
    });

    test('rejects an empty Linear child issue label for generate', () => {
      expect(() => timConfigSchema.parse({ generate: { linearChildIssueLabel: '   ' } })).toThrow();
    });

    test('rejects invalid generate.executor values', () => {
      expect(() => timConfigSchema.parse({ generate: { executor: 'invalid-executor' } })).toThrow();
    });

    test('generate config is undefined when not specified', () => {
      const result = timConfigSchema.parse({});
      expect(result.generate).toBeUndefined();
    });

    test('defaultOrchestrator is undefined when not specified', () => {
      const result = timConfigSchema.parse({});
      expect(result.defaultOrchestrator).toBeUndefined();
    });

    test('accepts small task executor and model overrides', () => {
      const result = timConfigSchema.parse({
        smallTasks: {
          executor: 'codex-cli',
          model: 'gpt-6-luna:medium',
        },
      });

      expect(result.smallTasks).toEqual({
        executor: 'codex-cli',
        model: 'gpt-6-luna:medium',
      });
    });

    test('accepts orchestrator model and effort overrides per executor', () => {
      const result = timConfigSchema.parse({
        orchestrator: {
          model: {
            claude: 'opus-4.1',
            codex: 'gpt-5-codex',
          },
          effort: {
            claude: 'max',
            codex: 'max',
          },
        },
      });

      expect(result.orchestrator?.model?.claude).toBe('opus-4.1');
      expect(result.orchestrator?.model?.codex).toBe('gpt-5-codex');
      expect(result.orchestrator?.effort?.claude).toBe('max');
      expect(result.orchestrator?.effort?.codex).toBe('max');
    });

    test('accepts prFix executor, model, and effort configuration', () => {
      const result = timConfigSchema.parse({
        prFix: {
          executor: 'codex-cli',
          model: 'gpt-5-codex',
          effort: 'xhigh',
        },
      });

      expect(result.prFix?.executor).toBe('codex-cli');
      expect(result.prFix?.model).toBe('gpt-5-codex');
      expect(result.prFix?.effort).toBe('xhigh');
    });

    test('accepts prFix web dropdown options', () => {
      const result = timConfigSchema.parse({
        prFix: {
          options: [{ executor: 'claude-code', model: 'opus' }, { executor: 'codex-cli' }],
        },
      });

      expect(result.prFix?.options).toEqual([
        { executor: 'claude-code', model: 'opus' },
        { executor: 'codex-cli' },
      ]);
    });

    test('rejects duplicate and empty prFix options', () => {
      expect(() =>
        timConfigSchema.parse({
          prFix: {
            options: [
              { executor: 'claude-code', model: 'opus' },
              { executor: 'claude-code', model: 'opus' },
            ],
          },
        })
      ).toThrow();
      expect(() => timConfigSchema.parse({ prFix: { options: [] } })).toThrow();
    });

    test('accepts ciFix executor, model, and effort configuration', () => {
      const result = timConfigSchema.parse({
        ciFix: {
          executor: 'codex-cli',
          model: 'gpt-5-codex',
          effort: 'xhigh',
        },
      });

      expect(result.ciFix?.executor).toBe('codex-cli');
      expect(result.ciFix?.model).toBe('gpt-5-codex');
      expect(result.ciFix?.effort).toBe('xhigh');
    });

    test('ciFix is optional and does not apply schema defaults', () => {
      expect(timConfigSchema.parse({}).ciFix).toBeUndefined();
    });

    test('rejects invalid ciFix executor, effort, and unknown fields', () => {
      expect(() =>
        timConfigSchema.parse({
          ciFix: {
            executor: 'copy-paste',
          },
        })
      ).toThrow();

      expect(() =>
        timConfigSchema.parse({
          ciFix: {
            effort: 'extreme',
          },
        })
      ).toThrow();

      expect(() =>
        timConfigSchema.parse({
          ciFix: {
            unsupported: true,
          },
        })
      ).toThrow();
    });

    test('accepts autoreview executor, model, and effort configuration', () => {
      const result = timConfigSchema.parse({
        autoreview: {
          executor: 'claude-code',
          model: 'opus-4.1',
          effort: 'max',
        },
      });

      expect(result.autoreview?.executor).toBe('claude-code');
      expect(result.autoreview?.model).toBe('opus-4.1');
      expect(result.autoreview?.effort).toBe('max');
    });

    test('autoreview config is undefined when not specified', () => {
      const result = timConfigSchema.parse({});
      expect(result.autoreview).toBeUndefined();
    });

    test('rejects invalid prFix executor values', () => {
      expect(() =>
        timConfigSchema.parse({
          prFix: {
            executor: 'copy-paste',
          },
        })
      ).toThrow();
    });

    test('rejects invalid autoreview executor, effort, and unknown fields', () => {
      expect(() =>
        timConfigSchema.parse({
          autoreview: {
            executor: 'copy-paste',
          },
        })
      ).toThrow();

      expect(() =>
        timConfigSchema.parse({
          autoreview: {
            effort: 'extreme',
          },
        })
      ).toThrow();

      expect(() =>
        timConfigSchema.parse({
          autoreview: {
            model: 'gpt-5-codex',
            unsupported: true,
          },
        })
      ).toThrow();
    });

    test('rejects unknown orchestrator model and effort fields', () => {
      expect(() =>
        timConfigSchema.parse({
          orchestrator: {
            model: { claudeCode: 'opus' },
          },
        })
      ).toThrow();

      expect(() =>
        timConfigSchema.parse({
          orchestrator: {
            effort: { openai: 'high' },
          },
        })
      ).toThrow();
    });

    test('rejects invalid orchestrator effort values', () => {
      expect(() =>
        timConfigSchema.parse({
          orchestrator: {
            effort: { claude: 'ultra' },
          },
        })
      ).toThrow();

      expect(() =>
        timConfigSchema.parse({
          orchestrator: {
            effort: { codex: 'invalid' },
          },
        })
      ).toThrow();
    });

    test('accepts any string for defaultOrchestrator (not restricted to enum)', () => {
      const config = { defaultOrchestrator: 'codex-cli' };
      const result = timConfigSchema.parse(config);
      expect(result.defaultOrchestrator).toBe('codex-cli');
    });

    test('accepts defaultSubagentExecutor with valid enum values', () => {
      for (const value of ['codex-cli', 'claude-code', 'dynamic'] as const) {
        const result = timConfigSchema.parse({ defaultSubagentExecutor: value });
        expect(result.defaultSubagentExecutor).toBe(value);
      }
    });

    test('rejects invalid defaultSubagentExecutor values', () => {
      expect(() => timConfigSchema.parse({ defaultSubagentExecutor: 'invalid' })).toThrow();
    });

    test('defaultSubagentExecutor is undefined when not specified', () => {
      const result = timConfigSchema.parse({});
      expect(result.defaultSubagentExecutor).toBeUndefined();
    });

    test('accepts dynamicSubagentInstructions as optional string', () => {
      const instructions = 'Always use codex for Rust, claude for TypeScript.';
      const config = { dynamicSubagentInstructions: instructions };
      const result = timConfigSchema.parse(config);
      expect(result.dynamicSubagentInstructions).toBe(instructions);
    });

    test('dynamicSubagentInstructions is undefined when not specified', () => {
      const result = timConfigSchema.parse({});
      expect(result.dynamicSubagentInstructions).toBeUndefined();
    });

    test('accepts orchestratorInstructionMode with valid enum values', () => {
      for (const value of ['detailed', 'delegated'] as const) {
        const result = timConfigSchema.parse({ orchestratorInstructionMode: value });
        expect(result.orchestratorInstructionMode).toBe(value);
      }
    });

    test('rejects invalid orchestratorInstructionMode values', () => {
      expect(() => timConfigSchema.parse({ orchestratorInstructionMode: 'smart' })).toThrow();
    });

    test('orchestratorInstructionMode is undefined when not specified', () => {
      const result = timConfigSchema.parse({});
      expect(result.orchestratorInstructionMode).toBeUndefined();
    });

    test('all three fields work together with other config fields', () => {
      const config = {
        defaultOrchestrator: 'claude-code',
        defaultSubagentExecutor: 'dynamic' as const,
        dynamicSubagentInstructions: 'Prefer codex for backend.',
        defaultExecutor: 'codex-cli',
        issueTracker: 'github' as const,
      };

      const result = timConfigSchema.parse(config);
      expect(result.defaultOrchestrator).toBe('claude-code');
      expect(result.defaultSubagentExecutor).toBe('dynamic');
      expect(result.dynamicSubagentInstructions).toBe('Prefer codex for backend.');
      expect(result.defaultExecutor).toBe('codex-cli');
    });

    test('accepts terminalInput as an optional boolean', () => {
      const enabled = timConfigSchema.parse({ terminalInput: true });
      const disabled = timConfigSchema.parse({ terminalInput: false });

      expect(enabled.terminalInput).toBe(true);
      expect(disabled.terminalInput).toBe(false);
    });

    test('terminalInput is undefined when not specified', () => {
      const result = timConfigSchema.parse({});
      expect(result.terminalInput).toBeUndefined();
    });

    test('rejects non-boolean terminalInput values', () => {
      expect(() => timConfigSchema.parse({ terminalInput: 'yes' })).toThrow();
    });

    test('accepts subagent model overrides per executor', () => {
      const result = timConfigSchema.parse({
        subagents: {
          implementer: {
            model: {
              claude: 'sonnet-4.6',
              codex: 'gpt-5-codex',
            },
          },
          tester: {
            model: {
              codex: 'gpt-5',
            },
          },
          reviewer: {
            model: {
              claude: 'opus-4.1',
            },
          },
        },
      });

      expect(result.subagents?.implementer?.model?.claude).toBe('sonnet-4.6');
      expect(result.subagents?.implementer?.model?.codex).toBe('gpt-5-codex');
      expect(result.subagents?.tester?.model?.codex).toBe('gpt-5');
      expect(result.subagents?.reviewer?.model?.claude).toBe('opus-4.1');
    });

    test('rejects unknown subagent model executors', () => {
      expect(() =>
        timConfigSchema.parse({
          subagents: {
            implementer: {
              model: {
                claudeCode: 'sonnet-4.6',
              },
            },
          },
        })
      ).toThrow();
    });
  });

  describe('planAutocompleteStatus field', () => {
    test('should accept "needs_review" value', () => {
      const result = timConfigSchema.parse({ planAutocompleteStatus: 'needs_review' });
      expect(result.planAutocompleteStatus).toBe('needs_review');
    });

    test('should accept "done" value', () => {
      const result = timConfigSchema.parse({ planAutocompleteStatus: 'done' });
      expect(result.planAutocompleteStatus).toBe('done');
    });

    test('should be undefined when not specified', () => {
      const result = timConfigSchema.parse({});
      expect(result.planAutocompleteStatus).toBeUndefined();
    });

    test('should reject invalid values', () => {
      expect(() => timConfigSchema.parse({ planAutocompleteStatus: 'invalid' })).toThrow();
    });
  });
});

test('quality accepts only hobby or production without a schema default', () => {
  expect(timConfigSchema.parse({ quality: 'hobby' }).quality).toBe('hobby');
  expect(timConfigSchema.parse({ quality: 'production' }).quality).toBe('production');
  expect(timConfigSchema.parse({}).quality).toBeUndefined();
  expect(getDefaultConfig().quality).toBe('production');
  expect(() => timConfigSchema.parse({ quality: 'relaxed' })).toThrow();
});
