import vercel from '../src/vercel.js';
import settings from '../src/settings.js';

export async function POST(request) {
  const headers = request.headers;
  // The schedule-only trigger makes this route private. These fields identify the configured run.
  if (headers.get('ce-type') !== 'com.vercel.schedule.v1beta' ||
      headers.get('ce-vssnamespace') !== 'default' ||
      headers.get('ce-vssschedulesource') !== 'static' ||
      headers.get('ce-vssschedulename') !== 'rond-news' || !headers.get('ce-id')) {
    return Response.json({ error: 'INVALID_SCHEDULE_EVENT' }, { status: 400 });
  }
  try {
    const result = await vercel.runVercelSchedule({
      scheduledTime: headers.get('ce-vssscheduledat'),
      manual: process.env.VERCEL_ENV !== 'production' || process.env.NEWS_DRY_RUN !== 'false',
    });
    console.log(JSON.stringify(result));
    const failed = result.mode === 'production' && !result.skipped && (!result.closed || result.status === 'failed');
    return Response.json(result, { status: failed ? 503 : 200 });
  } catch (error) {
    const code = settings.safeError(error, 'VERCEL_SCHEDULE_FAILED');
    console.error(code);
    return Response.json({ error: code }, { status: code === 'VERCEL_SCHEDULE_EXPIRED' ? 409 : 500 });
  }
}
