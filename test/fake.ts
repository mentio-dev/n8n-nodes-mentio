import type { IDataObject, IHttpRequestOptions } from 'n8n-workflow';

export interface Call {
	method: string;
	url: string;
	qs?: IDataObject;
	body?: unknown;
	headers?: IDataObject;
}

export type Responder = (call: Call) => unknown;

/** An HTTP error shaped like the ones n8n's request helper throws. */
export function httpError(
	status: number,
	body: unknown = { error: { code: 'not_found', message: 'Not found' } },
) {
	return Object.assign(new Error(`Request failed with status code ${status}`), {
		httpCode: String(status),
		response: { status, body },
	});
}

/**
 * The slice of n8n's function contexts these nodes use: parameters, static
 * data, credentials and the authenticated request helper (recorded).
 */
export function fakeContext(opts: {
	params?: Record<string, unknown>;
	staticData?: IDataObject;
	respond: Responder;
	webhookUrl?: string;
	headers?: Record<string, string>;
	body?: IDataObject;
	rawBody?: Buffer;
	mode?: string;
	executionId?: string;
}) {
	const calls: Call[] = [];
	const staticData = opts.staticData ?? {};
	const response = { statusCode: 200, sent: undefined as unknown };
	const node = {
		id: 'node-1',
		name: 'Mentio',
		type: 'n8n-nodes-mentio.mentio',
		typeVersion: 1,
		position: [0, 0],
		parameters: {},
	};
	const ctx = {
		calls,
		staticData,
		response,
		getNode: () => node,
		getNodeParameter: (name: string, _i?: unknown, fallback?: unknown) => {
			const params = opts.params ?? {};
			if (name in params) return params[name];
			if (typeof _i !== 'number' && _i !== undefined) return _i; // (name, fallback) signature of hooks
			return fallback;
		},
		getWorkflowStaticData: () => staticData,
		getCredentials: async () => ({ apiKey: 'mk_live_test', baseUrl: 'https://api.example.test/' }),
		getNodeWebhookUrl: () => opts.webhookUrl ?? 'https://n8n.example.test/webhook/abc/webhook',
		getWorkflow: () => ({ id: 'wf1', name: 'Route mentions', active: true }),
		getMode: () => opts.mode ?? 'trigger',
		getExecutionId: () => opts.executionId ?? 'exec-1',
		getInputData: () => [{ json: {} }],
		continueOnFail: () => false,
		getHeaderData: () => opts.headers ?? {},
		getBodyData: () => opts.body ?? {},
		getRequestObject: () => ({ rawBody: opts.rawBody }),
		getResponseObject: () => ({
			status(code: number) {
				response.statusCode = code;
				return this;
			},
			send(payload: unknown) {
				response.sent = payload;
				return this;
			},
			end() {
				return this;
			},
		}),
		logger: {
			warn: () => undefined,
			info: () => undefined,
			debug: () => undefined,
			error: () => undefined,
		},
		helpers: {
			returnJsonArray: (data: IDataObject | IDataObject[]) =>
				(Array.isArray(data) ? data : [data]).map((json) => ({ json })),
			httpRequestWithAuthentication: async (_cred: string, options: IHttpRequestOptions) => {
				const call: Call = {
					method: String(options.method ?? 'GET'),
					url: options.url,
					qs: options.qs as IDataObject | undefined,
					body: options.body,
					headers: options.headers as IDataObject | undefined,
				};
				calls.push(call);
				const result = opts.respond(call);
				if (result instanceof Error) throw result;
				return result;
			},
		},
	};
	return ctx;
}
