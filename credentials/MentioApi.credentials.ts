import type {
	IAuthenticateGeneric,
	Icon,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

export class MentioApi implements ICredentialType {
	name = 'mentioApi';

	displayName = 'Mentio API';

	icon: Icon = {
		light: 'file:../nodes/Mentio/mentio.svg',
		dark: 'file:../nodes/Mentio/mentio.dark.svg',
	};

	documentationUrl = 'https://docs.mentio.dev/integrations/n8n';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			placeholder: 'mk_live_...',
			description:
				'Create one on the API keys page of the Mentio dashboard (app.mentio.dev/api-keys). Triggers need a write key: they create a webhook channel and an alert rule.',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://api.mentio.dev',
			description:
				'The Mentio API host, without /v1. Change it only for a self-hosted or staging API.',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			// The same normalization as the nodes: no trailing slash, no /v1.
			baseURL: '={{$credentials.baseUrl.trim().replace(/\\/+$/, "").replace(/\\/v1$/, "")}}',
			url: '/v1/whoami',
		},
	};
}
