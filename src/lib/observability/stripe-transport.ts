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
                const body = await read();
                report('result', 'http', status >= 400 || body?.error ? 'failed' : 'success', status, body?.error?.code);
                return body;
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
