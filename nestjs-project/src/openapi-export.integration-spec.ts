import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportSpec } from './openapi-export';

describe('exportSpec (integration)', () => {
  let outputPath: string;
  let document: Record<string, unknown>;

  beforeAll(async () => {
    outputPath = join(tmpdir(), `openapi-test-${Date.now()}.json`);
    await exportSpec(outputPath);
    document = JSON.parse(readFileSync(outputPath, 'utf-8')) as Record<
      string,
      unknown
    >;
  }, 30_000);

  it('exports a valid OpenAPI 3.x document', () => {
    expect(document.openapi).toMatch(/^3\./);
  });

  it('sets info.title to "StreamTube API"', () => {
    const info = document.info as Record<string, unknown>;
    expect(info.title).toBe('StreamTube API');
  });

  it('sets info.version to "1.0"', () => {
    const info = document.info as Record<string, unknown>;
    expect(info.version).toBe('1.0');
  });

  it('includes access-token Bearer security scheme', () => {
    const components = document.components as Record<string, unknown>;
    const schemes = components.securitySchemes as Record<
      string,
      Record<string, unknown>
    >;
    expect(schemes['access-token']).toMatchObject({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });
  });

  it('includes non-empty components.schemas from DTO inference', () => {
    const components = document.components as Record<string, unknown>;
    const schemas = components.schemas as Record<string, unknown>;
    expect(Object.keys(schemas).length).toBeGreaterThan(0);
  });

  it('includes ApiErrorEnvelope schema with expected properties', () => {
    const components = document.components as Record<string, unknown>;
    const schemas = components.schemas as Record<
      string,
      Record<string, unknown>
    >;
    expect(schemas['ApiErrorEnvelope']).toBeDefined();
    const props = schemas['ApiErrorEnvelope'].properties as Record<
      string,
      unknown
    >;
    expect(props).toHaveProperty('statusCode');
    expect(props).toHaveProperty('error');
    expect(props).toHaveProperty('message');
    expect(props).toHaveProperty('code');
  });

  it('has at least one path with a 401 response referencing ApiErrorEnvelope', () => {
    const paths = document.paths as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    const apiErrorRef = '#/components/schemas/ApiErrorEnvelope';

    const hasRef = Object.values(paths).some((methods) =>
      Object.values(methods).some((operation) => {
        const responses = operation.responses as Record<
          string,
          Record<string, unknown>
        >;
        const r401 = responses?.['401'];
        if (!r401) return false;
        const content = r401.content as Record<string, Record<string, unknown>>;
        const jsonContent = content?.['application/json'];
        const schema = jsonContent?.schema as Record<string, unknown>;
        return schema?.['$ref'] === apiErrorRef;
      }),
    );

    expect(hasRef).toBe(true);
  });

  it('protected auth endpoints include access-token security requirement', () => {
    const paths = document.paths as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    const protectedPaths = [
      { path: '/auth/logout', method: 'post' },
      { path: '/auth/me', method: 'get' },
    ];

    for (const { path, method } of protectedPaths) {
      const operation = paths[path]?.[method];
      expect(operation).toBeDefined();
      const security = operation?.security as Array<Record<string, unknown>>;
      expect(security).toBeDefined();
      expect(security.some((req) => 'access-token' in req)).toBe(true);
    }
  });

  it('all auth endpoints have a non-empty summary', () => {
    const paths = document.paths as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    const authPaths = Object.entries(paths).filter(([p]) =>
      p.startsWith('/auth/'),
    );

    expect(authPaths.length).toBeGreaterThan(0);

    for (const [, methods] of authPaths) {
      for (const operation of Object.values(methods)) {
        expect(typeof operation.summary).toBe('string');
        expect((operation.summary as string).length).toBeGreaterThan(0);
      }
    }
  });

  // The videos capability (Fase 03): the export artifact must carry every route the
  // controller serves, so a later phase cannot silently drop an operation without
  // the suite failing (the frontend freshness check reads the same artifact).
  const videoOperations: Array<{ path: string; method: string }> = [
    { path: '/videos', method: 'post' },
    { path: '/videos/{id}/upload/parts', method: 'post' },
    { path: '/videos/{id}/upload/complete', method: 'post' },
    { path: '/videos/{id}/upload', method: 'delete' },
    { path: '/videos/{id}', method: 'get' },
    { path: '/videos/{id}/stream', method: 'get' },
    { path: '/videos/{id}/download', method: 'get' },
    { path: '/videos/{id}/thumbnail', method: 'get' },
  ];

  const operationAt = (
    path: string,
    method: string,
  ): Record<string, unknown> => {
    const paths = document.paths as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    return paths[path][method];
  };

  it('exports every videos path with its operation', () => {
    for (const { path, method } of videoOperations) {
      const operation = operationAt(path, method);
      expect(operation).toBeDefined();
    }
  });

  it('every videos operation carries a non-empty summary and the videos tag', () => {
    for (const { path, method } of videoOperations) {
      const operation = operationAt(path, method);
      expect(typeof operation.summary).toBe('string');
      expect((operation.summary as string).length).toBeGreaterThan(0);
      const tags = operation.tags as string[];
      expect(tags).toContain('videos');
    }
  });

  it('protected videos operations require the access-token scheme', () => {
    const protectedOperations = [
      { path: '/videos', method: 'post' },
      { path: '/videos/{id}/upload/parts', method: 'post' },
      { path: '/videos/{id}/upload/complete', method: 'post' },
      { path: '/videos/{id}/upload', method: 'delete' },
      { path: '/videos/{id}', method: 'get' },
      { path: '/videos/{id}/download', method: 'get' },
    ];

    for (const { path, method } of protectedOperations) {
      const operation = operationAt(path, method);
      const security = operation.security as Array<Record<string, unknown>>;
      expect(security).toBeDefined();
      expect(security.some((req) => 'access-token' in req)).toBe(true);
    }
  });

  it('optional-auth videos operations declare no security requirement', () => {
    const optionalAuthOperations = [
      { path: '/videos/{id}/stream', method: 'get' },
      { path: '/videos/{id}/thumbnail', method: 'get' },
    ];

    for (const { path, method } of optionalAuthOperations) {
      const operation = operationAt(path, method);
      expect(operation.security).toBeUndefined();
    }
  });

  it('every documented videos error response references ApiErrorEnvelope', () => {
    const apiErrorRef = '#/components/schemas/ApiErrorEnvelope';

    for (const { path, method } of videoOperations) {
      const operation = operationAt(path, method);
      const responses = operation.responses as Record<
        string,
        Record<string, unknown>
      >;

      const errorResponses = Object.entries(responses).filter(
        ([status]) => Number(status) >= 400,
      );

      // Every videos operation documents at least one error; otherwise the check
      // below would pass vacuously.
      expect(errorResponses.length).toBeGreaterThan(0);

      for (const [, response] of errorResponses) {
        const content = response.content as Record<
          string,
          Record<string, unknown>
        >;
        const jsonContent = content['application/json'];
        const schema = jsonContent.schema as Record<string, unknown>;
        expect(schema['$ref']).toBe(apiErrorRef);
      }
    }
  });
});
