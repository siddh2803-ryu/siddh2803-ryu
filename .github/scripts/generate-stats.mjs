import fs from "node:fs";
import path from "node:path";

const token = process.env.STATS_TOKEN;
const username = process.env.STATS_USERNAME || "siddh2803-ryu";

if (!token) {
  console.error(
    "Missing STATS_TOKEN secret. Add a GitHub Personal Access Token with read access to your private repositories under Settings -> Secrets and variables -> Actions -> STATS_TOKEN."
  );
  process.exit(1);
}

const now = new Date();
const year = now.getUTCFullYear();
const from = `${year}-01-01T00:00:00Z`;
const to = now.toISOString();

async function graphql(query, variables = {}) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "profile-stats-generator",
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    throw new Error(`GitHub GraphQL HTTP ${res.status}: ${await res.text()}`);
  }
  const json = await res.json();
  if (json.errors?.length) {
    throw new Error(`GitHub GraphQL errors: ${JSON.stringify(json.errors)}`);
  }
  return json.data;
}

function escapeXml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function exponentialCdf(x) {
  return 1 - Math.pow(2, -x);
}

function logNormalCdf(x) {
  return x / (1 + x);
}

function calculateRank({ commits, prs, issues, reviews, stars, repos }) {
  const score =
    (2 * exponentialCdf(commits / 250) +
      3 * exponentialCdf(prs / 50) +
      1 * exponentialCdf(issues / 25) +
      1 * exponentialCdf(reviews / 2) +
      4 * logNormalCdf(stars / 50) +
      1 * logNormalCdf(repos / 20)) /
    12;

  const percentile = (1 - score) * 100;
  let level = "C";
  if (percentile <= 1) level = "S";
  else if (percentile <= 12.5) level = "A+";
  else if (percentile <= 25) level = "A";
  else if (percentile <= 37.5) level = "A-";
  else if (percentile <= 50) level = "B+";
  else if (percentile <= 62.5) level = "B";
  else if (percentile <= 75) level = "B-";
  else if (percentile <= 87.5) level = "C+";

  return { level, progress: Math.max(0.04, Math.min(1, score)) };
}

async function fetchStats() {
  const statsQuery = `
    query ($login: String!, $from: DateTime!, $to: DateTime!) {
      user(login: $login) {
        name
        login
        contributionsCollection(from: $from, to: $to) {
          totalCommitContributions
          restrictedContributionsCount
          totalPullRequestContributions
          totalIssueContributions
          totalPullRequestReviewContributions
          totalRepositoriesWithContributedCommits
        }
        pullRequests(first: 1) { totalCount }
        issues(first: 1) { totalCount }
        repositoriesContributedTo(
          first: 1
          contributionTypes: [COMMIT, ISSUE, PULL_REQUEST, REPOSITORY]
        ) {
          totalCount
        }
      }
    }
  `;

  const data = await graphql(statsQuery, { login: username, from, to });
  const user = data.user;
  if (!user) throw new Error(`User "${username}" not found.`);

  const cc = user.contributionsCollection;
  const totalCommits = cc.totalCommitContributions + cc.restrictedContributionsCount;
  const totalPRs = Math.max(user.pullRequests.totalCount, cc.totalPullRequestContributions);
  const totalIssues = Math.max(user.issues.totalCount, cc.totalIssueContributions);
  const contributedTo = Math.max(
    user.repositoriesContributedTo.totalCount,
    cc.totalRepositoriesWithContributedCommits
  );

  // Paginate owned non-fork repos (public + private accessible by token)
  let stars = 0;
  const langBytes = new Map();
  let cursor = null;

  const reposQuery = `
    query ($login: String!, $cursor: String) {
      user(login: $login) {
        repositories(
          first: 100
          after: $cursor
          ownerAffiliations: OWNER
          isFork: false
        ) {
          pageInfo { hasNextPage endCursor }
          nodes {
            stargazerCount
            languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
              edges {
                size
                node { name color }
              }
            }
          }
        }
      }
    }
  `;

  while (true) {
    const repoData = await graphql(reposQuery, { login: username, cursor });
    const repoConn = repoData.user.repositories;
    for (const repo of repoConn.nodes || []) {
      stars += repo.stargazerCount || 0;
      for (const edge of repo.languages?.edges || []) {
        const name = edge.node.name;
        const color = edge.node.color || "#858585";
        const prev = langBytes.get(name) || { size: 0, color };
        langBytes.set(name, { size: prev.size + edge.size, color });
      }
    }
    if (!repoConn.pageInfo.hasNextPage) break;
    cursor = repoConn.pageInfo.endCursor;
  }

  const topLangs = [...langBytes.entries()]
    .map(([name, info]) => ({ name, size: info.size, color: info.color }))
    .sort((a, b) => b.size - a.size)
    .slice(0, 6);

  const rank = calculateRank({
    commits: totalCommits,
    prs: totalPRs,
    issues: totalIssues,
    reviews: cc.totalPullRequestReviewContributions,
    stars,
    repos: contributedTo,
  });

  return {
    displayName: user.name || user.login,
    year,
    stars,
    totalCommits,
    totalPRs,
    totalIssues,
    contributedTo,
    rank,
    topLangs,
  };
}

function renderStatsSvg(stats) {
  const radius = 40;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - stats.rank.progress);
  const title = escapeXml(`${stats.displayName}'s GitHub Stats`);

  const rows = [
    {
      label: "Total Stars Earned:",
      value: stats.stars.toLocaleString("en-US"),
      path: "M8 .25a.75.75 0 01.673.418l1.882 3.815 4.21.612a.75.75 0 01.416 1.279l-3.046 2.97.719 4.192a.75.75 0 01-1.088.791L8 12.347l-3.766 1.98a.75.75 0 01-1.088-.79l.72-4.194L.818 6.374a.75.75 0 01.416-1.28l4.21-.611L7.327.668A.75.75 0 018 .25zm0 2.445L6.615 5.5a.75.75 0 01-.564.41l-3.097.45 2.24 2.184a.75.75 0 01.216.664l-.528 3.084 2.769-1.456a.75.75 0 01.698 0l2.77 1.456-.53-3.084a.75.75 0 01.216-.664l2.24-2.183-3.096-.45a.75.75 0 01-.564-.41L8 2.694v.001z",
    },
    {
      label: `Total Commits (${stats.year}):`,
      value: stats.totalCommits.toLocaleString("en-US"),
      path: "M1.643 3.143L.427 1.927A.25.25 0 000 2.104V5.75c0 .138.112.25.25.25h3.646a.25.25 0 00.177-.427L2.715 4.215a6.5 6.5 0 11-1.18 4.458.75.75 0 10-1.493.154 8.001 8.001 0 101.6-5.684zM7.75 4a.75.75 0 01.75.75v2.992l2.028.812a.75.75 0 01-.557 1.392l-2.5-1A.75.75 0 017 8.25v-3.5A.75.75 0 017.75 4z",
    },
    {
      label: "Total PRs:",
      value: stats.totalPRs.toLocaleString("en-US"),
      path: "M7.177 3.073L9.573.677A.25.25 0 0110 .854v4.792a.25.25 0 01-.427.177L7.177 3.427a.25.25 0 010-.354zM3.75 2.5a.75.75 0 100 1.5.75.75 0 000-1.5zm-2.25.75a2.25 2.25 0 113 2.122v5.256a2.251 2.251 0 11-1.5 0V5.372A2.25 2.25 0 011.5 3.25zM11 2.5h-1V4h1a1 1 0 011 1v5.628a2.251 2.251 0 101.5 0V5A2.5 2.5 0 0011 2.5zm1 10.25a.75.75 0 111.5 0 .75.75 0 01-1.5 0zM3.75 12a.75.75 0 100 1.5.75.75 0 000-1.5z",
    },
    {
      label: "Total Issues:",
      value: stats.totalIssues.toLocaleString("en-US"),
      path: "M8 1.5a6.5 6.5 0 100 13 6.5 6.5 0 000-13zM0 8a8 8 0 1116 0A8 8 0 010 8zm9 3a1 1 0 11-2 0 1 1 0 012 0zm-.25-6.25a.75.75 0 00-1.5 0v3.5a.75.75 0 001.5 0v-3.5z",
    },
    {
      label: "Contributed to (last year):",
      value: stats.contributedTo.toLocaleString("en-US"),
      path: "M2 2.5A2.5 2.5 0 014.5 0h8.75a.75.75 0 01.75.75v12.5a.75.75 0 01-.75.75h-2.5a.75.75 0 110-1.5h1.75v-2h-8a1 1 0 00-.714 1.7.75.75 0 01-1.072 1.05A2.495 2.495 0 012 11.5v-9zm10.5-1V9h-8c-.356 0-.694.074-1 .208V2.5a1 1 0 011-1h8zM5 12.25v3.25a.25.25 0 00.4.2l1.45-1.087a.25.25 0 01.3 0L8.6 15.7a.25.25 0 00.4-.2v-3.25a.25.25 0 00-.25-.25h-3.5a.25.25 0 00-.25.25z",
    },
  ];

  const rowsSvg = rows
    .map(
      (r, i) => `
    <g transform="translate(25, ${i * 25})">
      <svg class="icon" viewBox="0 0 16 16" width="16" height="16">
        <path fill-rule="evenodd" d="${r.path}" />
      </svg>
      <text class="stat bold" x="25" y="12.5">${escapeXml(r.label)}</text>
      <text class="stat bold" x="225" y="12.5">${escapeXml(r.value)}</text>
    </g>`
    )
    .join("");

  return `<svg width="467" height="195" viewBox="0 0 467 195" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${title}">
  <title>${title}, Rank: ${escapeXml(stats.rank.level)}</title>
  <style>
    .header { font: 600 18px 'Segoe UI', Ubuntu, Sans-Serif; fill: #fff; }
    .stat { font: 600 14px 'Segoe UI', Ubuntu, "Helvetica Neue", Sans-Serif; fill: #9f9f9f; }
    .bold { font-weight: 700; }
    .icon { fill: #79ff97; }
    .rank-text { font: 800 24px 'Segoe UI', Ubuntu, Sans-Serif; fill: #9f9f9f; }
    .rank-circle-rim { stroke: #fff; fill: none; stroke-width: 6; opacity: 0.2; }
    .rank-circle { stroke: #fff; fill: none; stroke-width: 6; stroke-linecap: round; opacity: 0.85; stroke-dasharray: ${circumference.toFixed(2)}; stroke-dashoffset: ${dashOffset.toFixed(2)}; transform: rotate(-90deg); transform-origin: 0px 0px; }
  </style>
  <rect x="0.5" y="0.5" rx="4.5" width="466" height="194" fill="#151515" stroke="#e4e2e2" />
  <text x="25" y="35" class="header">${title}</text>
  <g transform="translate(0, 55)">
    <g transform="translate(385, 55)">
      <circle class="rank-circle-rim" cx="0" cy="0" r="${radius}" />
      <circle class="rank-circle" cx="0" cy="0" r="${radius}" />
      <text x="0" y="1" class="rank-text" text-anchor="middle" dominant-baseline="central">${escapeXml(stats.rank.level)}</text>
    </g>
    ${rowsSvg}
  </g>
</svg>
`;
}

function renderTopLangsSvg(topLangs) {
  const totalBytes = topLangs.reduce((sum, l) => sum + l.size, 0) || 1;
  const barWidth = 250;
  let x = 0;

  const bars = topLangs
    .map((l) => {
      const w = (l.size / totalBytes) * barWidth;
      const rect = `<rect mask="url(#rect-mask)" x="${x.toFixed(2)}" y="0" width="${Math.max(w, 0.5).toFixed(2)}" height="8" fill="${escapeXml(l.color)}" />`;
      x += w;
      return rect;
    })
    .join("\n    ");

  const legend = topLangs
    .map((l, i) => {
      const col = i < 3 ? 0 : 140;
      const row = (i % 3) * 25 + 25;
      const pct = ((l.size / totalBytes) * 100).toFixed(2);
      return `<g transform="translate(${col}, ${row})">
      <circle cx="5" cy="6" r="5" fill="${escapeXml(l.color)}" />
      <text x="15" y="10" class="lang-name">${escapeXml(l.name)} ${pct}%</text>
    </g>`;
    })
    .join("\n    ");

  return `<svg width="300" height="165" viewBox="0 0 300 165" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Most Used Languages">
  <title>Most Used Languages</title>
  <style>
    .header { font: 600 18px 'Segoe UI', Ubuntu, Sans-Serif; fill: #fff; }
    .lang-name { font: 400 11px 'Segoe UI', Ubuntu, Sans-Serif; fill: #9f9f9f; }
  </style>
  <rect x="0.5" y="0.5" rx="4.5" width="299" height="164" fill="#151515" stroke="#e4e2e2" />
  <text x="25" y="35" class="header">Most Used Languages</text>
  <g transform="translate(25, 55)">
    <mask id="rect-mask">
      <rect x="0" y="0" width="${barWidth}" height="8" fill="white" rx="5" />
    </mask>
    ${bars}
    ${legend}
  </g>
</svg>
`;
}

function updateReadmeToLocalSvgs() {
  const readmePath = path.resolve("README.md");
  if (!fs.existsSync(readmePath)) return;
  let content = fs.readFileSync(readmePath, "utf8");
  const updated = content
    .replace(
      /https:\/\/github-readme-stats[^"]*\/api\/top-langs\?[^"]*/,
      "./assets/top-langs.svg"
    )
    .replace(
      /https:\/\/github-readme-stats[^"]*\/api\?[^"]*/,
      "./assets/github-stats.svg"
    );
  if (updated !== content) {
    fs.writeFileSync(readmePath, updated, "utf8");
    console.log("Updated README.md to use local ./assets/*.svg cards.");
  }
}

async function main() {
  const stats = await fetchStats();
  fs.mkdirSync("assets", { recursive: true });
  fs.writeFileSync("assets/github-stats.svg", renderStatsSvg(stats), "utf8");
  fs.writeFileSync("assets/top-langs.svg", renderTopLangsSvg(stats.topLangs), "utf8");
  updateReadmeToLocalSvgs();
  console.log(
    `Generated stats: ${stats.totalCommits} commits (${stats.year}), ${stats.totalPRs} PRs, ${stats.totalIssues} issues, ${stats.stars} stars, rank ${stats.rank.level}`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
