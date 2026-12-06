import { FeishuDocumentsOpenApi } from './feishu-documents-openapi.mjs';
import { FeishuDriveOpenApi } from './feishu-drive-openapi.mjs';

// Queued saves and directory resolution must use the same verified user
// grant, including recovery after an ambiguous request. No CLI fallback.
export class FeishuOpenApiStorage extends FeishuDocumentsOpenApi {
  constructor(getUserAccessToken, options) {
    super(getUserAccessToken, options);
    this.drive = new FeishuDriveOpenApi(getUserAccessToken, options);
  }

  files(...args) { return this.drive.files(...args); }
  find(...args) { return this.drive.find(...args); }
  findFile(...args) { return this.drive.findFile(...args); }
  upload(...args) { return this.drive.upload(...args); }
  rename(...args) { return this.drive.rename(...args); }
}
