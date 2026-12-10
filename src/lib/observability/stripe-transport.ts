import Stripe from 'stripe';
import { attempt } from './suppliers';

// Observe the SDK transport so automatic retries and connection failures each count once.
export function stripeTransport() {
    const client = Stripe.createNodeHttpClient();
    const send = client.makeRequest.bind(client);
    client.makeRequest = async (...args) => {
        const report = attempt('stripe', 'payment');
        try {
            const response = await send(...args);
            const status = response.getStatusCode();
            report('attempt', 'http', status >= 400 ? 'failed' : 'unknown', status);
            const read = response.toJSON.bind(response);
            response.toJSON = async () => {
                try {
                    const body = await read();
                    const pending = body?.object === 'payment_intent' && body.status !== 'succeeded';
                    const failed = status >= 400 || body?.error || (pending && (body.last_payment_error || body.status === 'canceled'));
                    report('result', 'http', failed ? 'failed' : pending ? 'pending' : 'success', status,
                        body?.error?.code ?? body?.last_payment_error?.code);
                    return body;
                } catch (error) {
                    report('result', 'http', 'failed', status);
                    throw error;
                }
            };
            return response;
        } catch (error) {
            const timeout = error?.code === 'ETIMEDOUT';
            report('attempt', timeout ? 'timeout' : 'network', timeout ? 'timeout' : 'failed');
            throw error;
        }
    };
    return client;
}
