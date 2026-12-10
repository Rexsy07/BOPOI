import {
  handleRetentionTelemetry,
  type ApiRequest,
  type ApiResponse,
} from '../../server/retentionHandlers.js';

export default async function handler(req: ApiRequest, res: ApiResponse) {
  return handleRetentionTelemetry(req, res);
}
