import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { safeFetchInternetMedia } from '../visual_multimodal_engine';
import { validateUrlSafety } from '../autonomous_web_engine';

describe('Visual & Multimodal Media Suite Security & Execution', () => {
  it('1. Rejects SSRF attempt to local loopback media target', async () => {
    const localUrl = 'http://127.0.0.1:8080/private_image.png';
    const safety = await validateUrlSafety(localUrl);
    assert.equal(safety.safe, false, 'Local IP target must be blocked');

    await assert.rejects(
      async () => {
        await safeFetchInternetMedia(localUrl);
      },
      /SSRF Security Guard blocked media access/
    );
  });

  it('2. Rejects SSRF attempt to internal metadata endpoint', async () => {
    const metadataUrl = 'http://169.254.169.254/latest/meta-data/image.jpg';
    const safety = await validateUrlSafety(metadataUrl);
    assert.equal(safety.safe, false, 'AWS/GCP metadata address must be blocked');
  });

  it('3. Validates public HTTP image URL safety pass', async () => {
    const publicUrl = 'https://upload.wikimedia.org/wikipedia/commons/thumb/1/1b/Moore%27s_Law_Transistor_Count_1970-2020.png/320px-Moore%27s_Law_Transistor_Count_1970-2020.png';
    const safety = await validateUrlSafety(publicUrl);
    assert.equal(safety.safe, true, 'Public internet media URL should pass SSRF check');
  });
});
