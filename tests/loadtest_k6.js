import http from 'k6/http';
import { check, group, sleep } from 'k6';
import { Rate } from 'k6/metrics';

/**
 * Bopoi Production Load & Rate-Limit Stress Test (k6)
 *
 * Usage:
 *   k6 run -e BASE_URL=https://bopoi.vercel.app tests/loadtest_k6.js
 *   k6 run -e BASE_URL=http://localhost:3000 -e SUPABASE_JWT=<token> tests/loadtest_k6.js
 */
const BASE_URL = (__ENV.BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
const AUTH_JWT = __ENV.SUPABASE_JWT || '';

const serverErrors = new Rate('server_5xx_errors');

export const options = {
  scenarios: {
    browse_and_feed_spike: {
      executor: 'ramping-vus',
      startVUs: 5,
      stages: [
        { duration: '20s', target: 40 },
        { duration: '40s', target: 120 },
        { duration: '20s', target: 200 },
        { duration: '20s', target: 0 },
      ],
      gracefulRampDown: '10s',
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<1500'],
    server_5xx_errors: ['rate<0.01'], // Zero tolerance for unhandled 5xx crashes under spike
  },
};

const commonHeaders = {
  'Content-Type': 'application/json',
  Origin: BASE_URL,
  ...(AUTH_JWT ? { Authorization: `Bearer ${AUTH_JWT}` } : {}),
};

export default function () {
  group('Public GIF Proxy Cache Spike', () => {
    const trendingRes = http.get(`${BASE_URL}/api/gifs/trending?page=1&per_page=18`, {
      headers: { Origin: BASE_URL },
    });
    serverErrors.add(trendingRes.status >= 500);
    check(trendingRes, {
      'trending GIFs handled cleanly (200/429/503 when unconfigured)': (r) =>
        [200, 429, 503].includes(r.status),
      'nosniff header present': (r) => r.headers['X-Content-Type-Options'] === 'nosniff',
    });
  });

  group('Two-Tower Feed Candidate Scoring', () => {
    const payload = JSON.stringify({
      userId: `load_vu_${__VU}`,
      bio: 'CS sophomore interested in tech, late-night campus coffee, and music',
      interestTags: ['tech', 'music', 'campus'],
      recentEngagedSignals: ['Midterm survival tips thread'],
      postsSnapshot: [
        {
          id: `load-post-${__ITER % 10}`,
          type: 'confession',
          category: 'Confessions',
          content: 'Does anyone else study better at 2 AM?',
          hashtags: ['campus', 'study'],
        },
      ],
    });

    const feedRes = http.post(`${BASE_URL}/api/retention/feed-candidates`, payload, {
      headers: commonHeaders,
    });
    serverErrors.add(feedRes.status >= 500);
    check(feedRes, {
      'feed-candidates returns 200 or graceful 429 rate-limit': (r) =>
        r.status === 200 || r.status === 429,
    });
  });

  group('PYMK Graph Cache Hit Stress', () => {
    const pymkPayload = JSON.stringify({
      userId: `load_vu_${__VU}`,
      username: `student_${__VU}`,
      campusId: 'global',
      interestTags: ['gaming', 'music'],
      edges: [
        { followerUsername: `student_${__VU}`, followingUsername: 'alex' },
        { followerUsername: 'alex', followingUsername: 'maya' },
      ],
      profiles: [
        { username: 'alex', bio: 'tech', isVerified: true, followersCount: 120 },
        { username: 'maya', bio: 'gaming & music', isVerified: false, followersCount: 45 },
      ],
    });

    const pymkRes = http.post(`${BASE_URL}/api/retention/pymk`, pymkPayload, {
      headers: commonHeaders,
    });
    serverErrors.add(pymkRes.status >= 500);
    check(pymkRes, {
      'pymk returns 200 or bounded 429': (r) => r.status === 200 || r.status === 429,
    });
  });

  group('Invalid Input Rejection Edge Check', () => {
    const badRes = http.post(
      `${BASE_URL}/api/auth/signup`,
      JSON.stringify({ username: 'x', displayName: '', password: '123' }),
      { headers: commonHeaders }
    );
    serverErrors.add(badRes.status >= 500);
    check(badRes, {
      'malformed signup rejected with 400 or 429 (or 503 if server role unconfigured)': (r) =>
        [400, 429, 503].includes(r.status),
    });
  });

  sleep(0.4);
}
