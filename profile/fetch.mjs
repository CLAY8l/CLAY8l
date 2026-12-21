import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(__dirname, "config.json");
const OUT_DIR = path.join(__dirname, "data");
const OUT_PATH = path.join(OUT_DIR, "github.json");

const token = process.env.GITHUB_TOKEN;
if (!token) {
  console.log(
    "No GITHUB_TOKEN found. Skipping GitHub data fetch (render will use sample data if no cached file exists)."
  );
  process.exit(0);
}

const config = JSON.parse(await fs.readFile(CONFIG_PATH, "utf8"));
const login = config.username;

if (!login) {
  console.error("Missing 'username' in profile/config.json.");
  process.exit(1);
}

async function graphql(query, variables = {}) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "profile-cards-fetcher",
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub GraphQL HTTP ${res.status}: ${body}`);
  }

  const json = await res.json();
  if (json.errors && json.errors.length > 0) {
    throw new Error(`GitHub GraphQL errors: ${JSON.stringify(json.errors)}`);
  }
  return json.data;
}

const OVERVIEW_QUERY = `
  query ($login: String!) {
    user(login: $login) {
      login
      name
      followers {
        totalCount
      }
      repositories(ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC) {
        totalCount
      }
      pullRequests {
        totalCount
      }
      issues {
        totalCount
      }
      contributionsCollection {
        totalCommitContributions
        restrictedContributionsCount
        totalPullRequestContributions
        totalIssueContributions
        totalRepositoryContributions
        contributionCalendar {
          totalContributions
          weeks {
            contributionDays {
              date
              weekday
              contributionCount
              color
            }
          }
        }
      }
    }
  }
`;

const REPOS_QUERY = `
  query ($login: String!, $after: String) {
    user(login: $login) {
      repositories(
        first: 100
        after: $after
        ownerAffiliations: OWNER
        isFork: false
        privacy: PUBLIC
        orderBy: { field: STARGAZERS, direction: DESC }
      ) {
        totalCount
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          name
          stargazerCount
          languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
            edges {
              size
              node {
                name
                color
              }
            }
          }
        }
      }
    }
  }
`;

async function main() {
  console.log(`Fetching GitHub data for @${login}...`);
  const overviewData = await graphql(OVERVIEW_QUERY, { login });
  const user = overviewData.user;
  if (!user) {
    throw new Error(`User '${login}' not found.`);
  }

  const allRepos = [];
  let after = null;
  let hasNextPage = true;
  while (hasNextPage) {
    const repoData = await graphql(REPOS_QUERY, { login, after });
    const conn = repoData.user.repositories;
    allRepos.push(...(conn.nodes || []));
    hasNextPage = conn.pageInfo.hasNextPage;
    after = conn.pageInfo.endCursor;
  }

  let stars = 0;
  const langMap = new Map();
  for (const repo of allRepos) {
    stars += repo.stargazerCount || 0;
    for (const edge of repo.languages?.edges || []) {
      const name = edge.node?.name;
      if (!name) continue;
      const existing = langMap.get(name) || { name, size: 0, color: edge.node.color || "#888888" };
      existing.size += edge.size || 0;
      langMap.set(name, existing);
    }
  }

  const languages = [...langMap.values()].sort((a, b) => b.size - a.size);
  const cc = user.contributionsCollection;
  const calendar = cc.contributionCalendar;
  const days = calendar.weeks.flatMap((w) => w.contributionDays);

  const payload = {
    fetchedAt: new Date().toISOString(),
    username: user.login,
    name: user.name,
    stats: {
      commits: (cc.totalCommitContributions || 0) + (cc.restrictedContributionsCount || 0),
      prs: user.pullRequests?.totalCount ?? cc.totalPullRequestContributions ?? 0,
      issues: user.issues?.totalCount ?? cc.totalIssueContributions ?? 0,
      stars,
      repos: user.repositories?.totalCount ?? allRepos.length,
      followers: user.followers?.totalCount ?? 0,
    },
    contributions: {
      total: calendar.totalContributions || 0,
      weeks: calendar.weeks.map((w) =>
        w.contributionDays.map((d) => ({
          date: d.date,
          weekday: d.weekday,
          count: d.contributionCount,
        }))
      ),
      dayCount: days.length,
    },
    languages,
  };

  await fs.mkdir(OUT_DIR, { recursive: true });
  await fs.writeFile(OUT_PATH, JSON.stringify(payload, null, 2) + "\n", "utf8");
  console.log(`Saved GitHub data to ${path.relative(ROOT, OUT_PATH)}.`);
  console.log(
    `Summary: ${payload.contributions.total} contributions, ${payload.stats.commits} commits, ${payload.stats.prs} PRs, ${payload.stats.issues} issues, ${payload.stats.stars} stars, ${payload.stats.repos} repos, ${payload.stats.followers} followers, ${languages.length} languages.`
  );
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
