// ONE paid request: a 3 second 720p portrait Omni 1.2 Flash clip from one reference image (9 credits). Run only with the owner's approval:
//   SOMA_MAX_PAID_REQUESTS=1 node local/connected.mjs validate-omni <portrait image>
import '../src/lib/script-guard';
import * as fs from 'node:fs';
import { useapiProvider } from '../src/providers/useapi/provider';

async function main() {
  const image = process.argv[2];
  if (!image || !fs.existsSync(image)) throw new Error('Give the path of a portrait reference image.');
  if (process.env.SOMA_MAX_PAID_REQUESTS === '0') throw new Error('No paid request is allowed (SOMA_MAX_PAID_REQUESTS=0). Nothing was sent.');
  const ref = await useapiProvider.uploadReferenceImage({ imagePath: image, contentType: image.endsWith('.png') ? 'image/png' : 'image/jpeg', email: process.env.GOOGLE_FLOW_EMAIL! });
  const job = await useapiProvider.submitGeneration({ prompt: 'The person looks at the camera, smiles and says "Hello." Keep the person, clothing, setting and framing of the reference image. No on-screen text.', model: 'omni-flash-1.2', referenceImageMediaId: ref.mediaGenerationId, duration: 3, aspectRatio: 'portrait', resolution: '720p', correlationId: `v1-validate-${Date.now()}` });
  console.log('accepted, job', job.jobId.replace(/email:.*?-bot/, 'email:[hidden]-bot'));
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 15_000));
    const s = await useapiProvider.pollJob(job.jobId);
    console.log('status', s.status, s.remainingCredits != null ? `credits left ${s.remainingCredits}` : '');
    if (s.status === 'failed') throw new Error(s.errorMessage ?? 'failed');
    if (s.status === 'completed' && s.videoUrl) {
      const dl = await useapiProvider.downloadVideo({ jobId: job.jobId, signedUrl: s.videoUrl, outputMediaGenerationId: s.outputMediaGenerationId ?? null, jobCompletedAt: Date.now() });
      console.log('saved', dl.tempPath.replace(/email:.*?-bot/, 'email:[hidden]-bot'));
      return;
    }
  }
  throw new Error('Not finished after 15 minutes. The job id above can be polled again; it is not resubmitted.');
}
main().catch((e) => { console.error(e.message); process.exit(1); });
