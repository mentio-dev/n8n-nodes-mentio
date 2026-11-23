import type {
	IDataObject,
	IHookFunctions,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import {
	ACCOUNT_EVENT_OPTIONS,
	ATTENTION_EVENT_OPTIONS,
	headerValue,
	INTENT_OPTIONS,
	mentioApiRequest,
	PLATFORM_OPTIONS,
	SENTIMENT_OPTIONS,
	statusOf,
	toNodeError,
	toList,
	verifyMentioSignature,
} from '../Mentio/GenericFunctions';

/** What the trigger remembers between activation and deactivation. */
export interface TriggerState {
	channelId?: string;
	alertId?: string;
	secret?: string;
	webhookUrl?: string;
}

type TriggerEvent = 'mention' | 'attention' | 'accountEvent';

/**
 * The subscription of one webhook mode. Test and production are two
 * subscriptions of the same node (n8n's test URL has /webhook-test/), so
 * testing an active workflow neither reads nor deletes the production one.
 * Within a mode, a URL change (a new host) is caught by checkExists, which
 * removes the old channel and subscribes again.
 */
export function subscriptionFor(
	staticData: IDataObject,
	webhookUrl: string | undefined,
): TriggerState {
	const key = webhookUrl?.includes('/webhook-test/') ? 'test' : 'production';
	const all = (staticData.subscriptions ??= {}) as Record<string, TriggerState>;
	return (all[key] ??= {});
}

/** The alert rule body for a mention trigger, from the node's parameters. */
export function mentionRuleFilter(params: {
	everyMatch: boolean;
	minRelevance?: number;
	keywordIds: string[];
	platforms: string[];
	sentiments: string[];
	intents: string[];
}): IDataObject {
	const filter: IDataObject = {};
	if (params.everyMatch) filter.minRelevance = 0;
	// Under 40 a rule also receives scored noise; that is what Every Match is for.
	else if (typeof params.minRelevance === 'number' && params.minRelevance > 40)
		filter.minRelevance = params.minRelevance;
	if (params.keywordIds.length) filter.keywordIds = params.keywordIds;
	if (params.platforms.length) filter.platforms = params.platforms;
	if (params.sentiments.length) filter.sentiments = params.sentiments;
	if (params.intents.length) filter.intents = params.intents;
	return filter;
}

/** Channel and rule names: "n8n: <workflow>", within the API's 80 characters. */
export function subscriptionName(workflowName: string | undefined): string {
	const name = `n8n: ${workflowName?.trim() || 'workflow'}`;
	return name.length > 80 ? `${name.slice(0, 79)}…` : name;
}

/** GET a resource, null when it is gone (404). */
async function getOrNull(ctx: IHookFunctions, path: string): Promise<IDataObject | null> {
	try {
		return await mentioApiRequest.call(ctx, 'GET', path);
	} catch (error) {
		if (statusOf(error) === 404) return null;
		throw toNodeError(ctx.getNode(), error);
	}
}

async function deleteQuietly(ctx: IHookFunctions, path: string): Promise<void> {
	try {
		await mentioApiRequest.call(ctx, 'DELETE', path);
	} catch (error) {
		if (statusOf(error) !== 404) throw toNodeError(ctx.getNode(), error);
	}
}

export class MentioTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Mentio Trigger',
		name: 'mentioTrigger',
		icon: { light: 'file:../Mentio/mentio.svg', dark: 'file:../Mentio/mentio.dark.svg' },
		group: ['trigger'],
		version: 1,
		subtitle: '={{$parameter["event"]}}',
		description: 'Starts the workflow when Mentio finds a mention or opens an attention item',
		defaults: { name: 'Mentio Trigger' },
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'mentioApi', required: true }],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'POST',
				responseMode: 'onReceived',
				path: 'webhook',
			},
		],
		properties: [
			{
				displayName:
					'On activation this node creates a webhook channel in your Mentio workspace (and an alert rule for mentions), and removes them on deactivation. n8n must be reachable from the internet; if it is not, use the Mentio Polling Trigger.',
				name: 'notice',
				type: 'notice',
				default: '',
			},
			{
				displayName: 'Trigger On',
				name: 'event',
				type: 'options',
				default: 'mention',
				options: [
					{
						name: 'New Mention',
						value: 'mention',
						description: 'A mention passed the filter below, right after the classifier scored it',
					},
					{
						name: 'Attention Item',
						value: 'attention',
						description:
							'A spike, a negative sentiment jump, a noisy keyword or a failing channel or feed',
					},
					{
						name: 'Account Event',
						value: 'accountEvent',
						description: 'A keyword capped, paused or resumed, or the wallet running low',
					},
				],
			},
			{
				displayName: 'Every Match',
				name: 'everyMatch',
				type: 'boolean',
				default: false,
				description:
					'Whether to also receive the matches the classifier scored as noise. Off: relevant mentions only (relevance 40 and up).',
				displayOptions: { show: { event: ['mention'] } },
			},
			{
				displayName: 'Filters',
				name: 'filters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: { show: { event: ['mention'] } },
				options: [
					{
						displayName: 'Intents',
						name: 'intents',
						type: 'multiOptions',
						default: [],
						options: INTENT_OPTIONS,
						description: 'Only mentions tagged with at least one of these',
					},
					{
						displayName: 'Keyword IDs',
						name: 'keywordIds',
						type: 'string',
						default: '',
						placeholder: 'kw_..., kw_...',
						description: 'Only these keywords, comma-separated',
					},
					{
						displayName: 'Minimum Relevance',
						name: 'minRelevance',
						type: 'number',
						typeOptions: { minValue: 0, maxValue: 100 },
						default: 40,
						description:
							'Only mentions scored at least this, 40 to 100 (40 is the relevance line). Ignored with Every Match.',
					},
					{
						displayName: 'Platforms',
						name: 'platforms',
						type: 'multiOptions',
						default: [],
						options: PLATFORM_OPTIONS,
					},
					{
						displayName: 'Sentiments',
						name: 'sentiments',
						type: 'multiOptions',
						default: [],
						options: SENTIMENT_OPTIONS,
					},
				],
			},
			{
				displayName: 'Attention Events',
				name: 'attentionEvents',
				type: 'multiOptions',
				default: [
					'mention.spike',
					'sentiment.negative_spike',
					'keyword.noisy',
					'channel.failing',
					'feed.failing',
				],
				options: ATTENTION_EVENT_OPTIONS,
				displayOptions: { show: { event: ['attention'] } },
			},
			{
				displayName: 'Account Events',
				name: 'accountEvents',
				type: 'multiOptions',
				default: ['keyword.capped', 'wallet.low', 'wallet.paused'],
				options: ACCOUNT_EVENT_OPTIONS,
				displayOptions: { show: { event: ['accountEvent'] } },
			},
			{
				displayName: 'Output',
				name: 'output',
				type: 'options',
				default: 'data',
				options: [
					{
						name: 'Resource Only',
						value: 'data',
						description:
							'The mention (or the event facts) with the event name and delivery ID added',
					},
					{
						name: 'Full Delivery',
						value: 'envelope',
						description: 'The signed delivery as sent: ID, event, createdAt, alert and data',
					},
				],
			},
		],
	};

	webhookMethods = {
		default: {
			async checkExists(this: IHookFunctions): Promise<boolean> {
				const webhookUrl = this.getNodeWebhookUrl('default');
				const state = subscriptionFor(this.getWorkflowStaticData('node'), webhookUrl);
				if (!state.channelId) return false;
				const event = this.getNodeParameter('event') as TriggerEvent;
				const channel = await getOrNull(
					this,
					`/v1/channels/${encodeURIComponent(state.channelId)}`,
				);
				const config = (channel?.config ?? {}) as IDataObject;
				const ruleOk =
					event !== 'mention' ||
					(state.alertId !== undefined &&
						(await getOrNull(this, `/v1/alerts/${encodeURIComponent(state.alertId)}`)) !== null);
				if (channel && config.url === webhookUrl && state.secret && ruleOk) return true;
				// Half a subscription (or one for another URL): remove what is left and start over.
				if (state.alertId)
					await deleteQuietly(this, `/v1/alerts/${encodeURIComponent(state.alertId)}`);
				if (state.channelId)
					await deleteQuietly(this, `/v1/channels/${encodeURIComponent(state.channelId)}`);
				delete state.channelId;
				delete state.alertId;
				delete state.secret;
				delete state.webhookUrl;
				return false;
			},

			async create(this: IHookFunctions): Promise<boolean> {
				const webhookUrl = this.getNodeWebhookUrl('default');
				const state = subscriptionFor(this.getWorkflowStaticData('node'), webhookUrl);
				if (!webhookUrl)
					throw new NodeOperationError(this.getNode(), 'n8n gave this node no webhook URL');
				const event = this.getNodeParameter('event') as TriggerEvent;
				const name = subscriptionName(this.getWorkflow().name);

				const channelBody: IDataObject = { kind: 'webhook', url: webhookUrl, label: name };
				if (event === 'attention')
					channelBody.events = this.getNodeParameter('attentionEvents', []) as string[];
				if (event === 'accountEvent')
					channelBody.events = this.getNodeParameter('accountEvents', []) as string[];
				if (event !== 'mention' && !(channelBody.events as string[]).length) {
					throw new NodeOperationError(this.getNode(), 'Pick at least one event');
				}

				const channel = await mentioApiRequest.call(this, 'POST', '/v1/channels', channelBody);
				const channelId = typeof channel.id === 'string' ? channel.id : undefined;
				const secret =
					typeof (channel.config as IDataObject | undefined)?.secret === 'string'
						? ((channel.config as IDataObject).secret as string)
						: undefined;
				if (!channelId || !secret) {
					if (channelId) await deleteQuietly(this, `/v1/channels/${encodeURIComponent(channelId)}`);
					throw new NodeOperationError(
						this.getNode(),
						'Mentio created no webhook channel with a signing secret',
					);
				}

				let alertId: string | undefined;
				if (event === 'mention') {
					const filters = this.getNodeParameter('filters', {}) as IDataObject;
					const filter = mentionRuleFilter({
						everyMatch: this.getNodeParameter('everyMatch', false) as boolean,
						minRelevance:
							typeof filters.minRelevance === 'number' ? filters.minRelevance : undefined,
						keywordIds: toList(filters.keywordIds),
						platforms: toList(filters.platforms),
						sentiments: toList(filters.sentiments),
						intents: toList(filters.intents),
					});
					try {
						const alert = await mentioApiRequest.call(this, 'POST', '/v1/alerts', {
							name,
							mode: 'instant',
							event: 'mention.matched',
							filter,
							channelIds: [channelId],
						});
						alertId = typeof alert.id === 'string' ? alert.id : undefined;
					} catch (error) {
						await deleteQuietly(this, `/v1/channels/${encodeURIComponent(channelId)}`);
						throw toNodeError(this.getNode(), error);
					}
				}

				state.channelId = channelId;
				state.secret = secret;
				state.webhookUrl = webhookUrl;
				if (alertId) state.alertId = alertId;
				return true;
			},

			async delete(this: IHookFunctions): Promise<boolean> {
				const state = subscriptionFor(
					this.getWorkflowStaticData('node'),
					this.getNodeWebhookUrl('default'),
				);
				try {
					if (state.alertId)
						await deleteQuietly(this, `/v1/alerts/${encodeURIComponent(state.alertId)}`);
					if (state.channelId)
						await deleteQuietly(this, `/v1/channels/${encodeURIComponent(state.channelId)}`);
				} catch (error) {
					// n8n retries a failed delete on the next deactivation; say what is left behind.
					this.logger.warn(
						`Mentio Trigger could not remove its webhook channel ${state.channelId ?? ''} or alert rule ${state.alertId ?? ''}: ${(error as Error).message}`,
					);
					return false;
				}
				delete state.channelId;
				delete state.alertId;
				delete state.secret;
				delete state.webhookUrl;
				return true;
			},
		},
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const state = subscriptionFor(
			this.getWorkflowStaticData('node'),
			this.getNodeWebhookUrl('default'),
		);
		const req = this.getRequestObject();
		const headers = this.getHeaderData() as Record<string, unknown>;
		const body = this.getBodyData();
		const rawBody =
			(req as unknown as { rawBody?: Buffer }).rawBody ?? Buffer.from(JSON.stringify(body));

		const valid = verifyMentioSignature({
			rawBody,
			timestamp: headerValue(headers, 'x-mentions-timestamp'),
			signature: headerValue(headers, 'x-mentions-signature-v2'),
			secret: state.secret ?? '',
		});
		if (!valid) {
			const res = this.getResponseObject();
			res.status(401).send('Invalid Mentio signature').end();
			return { noWebhookResponse: true };
		}

		const output = this.getNodeParameter('output', 'data') as string;
		if (output === 'envelope') return { workflowData: [this.helpers.returnJsonArray(body)] };
		return { workflowData: [this.helpers.returnJsonArray(deliveryToItem(body))] };
	}
}

/** The resource of a delivery with its event name and delivery id beside it. */
export function deliveryToItem(body: IDataObject): IDataObject {
	const data =
		body.data && typeof body.data === 'object' && !Array.isArray(body.data)
			? (body.data as IDataObject)
			: {};
	return { ...data, event: body.event, deliveryId: body.id, alert: body.alert ?? null };
}
