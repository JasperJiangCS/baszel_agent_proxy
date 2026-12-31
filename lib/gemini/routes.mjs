import { readJsonBody } from '../proxy.mjs';

export function geminiRoutes(service) {
  const get = (path, handler) => ({ method: 'GET', path: `/_agy/gemini/${path}`, auth: 'admin', handler });
  const post = (path, action) => ({ method: 'POST', path: `/_agy/gemini/${path}`, auth: 'admin',
    handler: async req => action(await readJsonBody(req, 1024)) });
  return [
    get('usage', () => service ? service.usage() : { disabled: true }),
    ...(service ? [
      get('version', service.getVersion), get('gateway', service.stats),
      post('refresh', service.refresh), post('test', service.testModel),
    ] : []),
  ];
}
