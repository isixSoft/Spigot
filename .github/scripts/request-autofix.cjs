// 自动修复:在 PR 上发一条 `/opencode ...` 评论,让 OpenCode 的 GitHub Action 来修。
// 只在 Spigot 用(nodes-sub 合并即上线,不做自动修复)。
//
// 为什么要用 BOT_TOKEN(个人令牌)发评论,不用 GITHUB_TOKEN:
//   GitHub 规定,用 GITHUB_TOKEN 产生的事件(包括评论)不会再触发其他工作流,
//   那样 opencode.yml 永远收不到这条评论。
//
// 防止死循环:同一个 PR 最多请求 MAX 次。到上限就停下,打 needs-owner 标签并 @ 仓库主人。

const MAX = 3;
const MARK = '<!-- autofix-request -->';
const STOP_MARK = '<!-- autofix-stopped -->';

function tail(text, n) {
  const lines = String(text).replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/);
  return lines.slice(-n).join('\n');
}

/**
 * @param reason 'ci' | 'review' | 'conflict'
 */
module.exports = async ({ github, context, core }, { reason, prNumber, detail }) => {
  const { owner, repo } = context.repo;
  const number = Number(prNumber || (context.payload.pull_request && context.payload.pull_request.number));
  const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: number, per_page: 100 });
  const used = comments.filter((c) => c.body && c.body.includes(MARK)).length;

  if (used >= MAX) {
    if (!comments.some((c) => c.body && c.body.includes(STOP_MARK))) {
      await github.rest.issues.createComment({
        owner,
        repo,
        issue_number: number,
        body: `@${owner} 自动修复已经试了 ${MAX} 次还是不过,已停止,需要你来看一下。\n\n最近一次失败:${detail || '见 Checks'}\n\n${STOP_MARK}`,
      });
      await github.rest.issues.addLabels({ owner, repo, issue_number: number, labels: ['needs-owner'] });
    }
    core.warning(`PR #${number} 已达自动修复上限 ${MAX} 次,不再请求。`);
    return;
  }

  // 去重:上一次请求之后 PR 分支还没有新提交,说明 OpenCode 还在修(或还没开始),不重复叫
  const requests = comments.filter((c) => c.body && c.body.includes(MARK));
  if (requests.length) {
    const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: number });
    const { data: commit } = await github.rest.repos.getCommit({ owner, repo, ref: pr.head.sha });
    const lastAsk = new Date(requests[requests.length - 1].created_at).getTime();
    const lastPush = new Date(commit.commit.committer.date).getTime();
    if (lastPush < lastAsk) {
      core.info(`PR #${number} 上一次修复请求之后还没有新提交,不重复请求。`);
      return;
    }
  }

  let evidence = '';
  if (reason === 'ci') {
    // 把失败 job 的日志尾巴直接贴进评论,OpenCode 不用再去翻 Actions 日志
    const { data } = await github.rest.actions.listJobsForWorkflowRun({ owner, repo, run_id: context.runId, per_page: 100 });
    const failed = data.jobs.filter((j) => j.conclusion === 'failure');
    for (const j of failed) {
      let log = '';
      try {
        const res = await github.rest.actions.downloadJobLogsForWorkflowRun({ owner, repo, job_id: j.id });
        log = tail(typeof res.data === 'string' ? res.data : Buffer.from(res.data).toString('utf8'), 80);
      } catch (e) {
        log = `(拿不到日志:${e.message})`;
      }
      evidence += `\n<details><summary>失败的 job:${j.name}</summary>\n\n${j.html_url}\n\n\`\`\`\n${log}\n\`\`\`\n</details>\n`;
    }
  }

  const what = {
    ci: 'CI 检查失败了',
    review: '代理审查要求修改(意见见上面带 REVIEW-VERDICT 的那条评论)',
    conflict: '这个分支和 main 有冲突,自动更新失败了',
  }[reason];

  const body = [
    `/opencode ${what}。这是第 ${used + 1}/${MAX} 次自动修复请求。`,
    '',
    '要求:',
    '1. 先读仓库根目录 AGENTS.md,按里面的规则做。',
    '2. 找到根因再修,直接推到当前 PR 分支。不要新开 PR。',
    '3. 不许删除、跳过或放宽测试,不许改 CI 配置或 .github/ 下的文件来绕过检查。',
    reason === 'conflict' ? '4. 把最新的 main 合进来,解决冲突,确保原有功能和 main 上的新改动都保留。' : '4. 改完在本地跑一遍相关检查。',
    '5. 推完后更新 PR 正文的「验证记录」,写明这次修了什么、跑了什么。',
    detail ? `\n详情:${detail}` : '',
    evidence,
    MARK,
  ].join('\n');

  await github.rest.issues.createComment({ owner, repo, issue_number: number, body });
  core.info(`已请求 OpenCode 修复 PR #${number}(${used + 1}/${MAX})`);
};
