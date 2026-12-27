import type { SessionProgress } from "../../core/sessionControl.js";

export interface ControlReply {
  action: "progress" | "pause" | "continue" | "cancel";
  progress: SessionProgress;
}

const statusQuestions = [
  /^(?:请|麻烦)?(?:先)?(?:说下|说一下|汇报一下|汇报|看看|查看)?(?:现在|目前|当前)?(?:的)?(?:任务)?(?:进度|进展)(?:怎么样了?|如何了?|呢|到哪(?:里|一步)?了?|咋样了?|怎样了?)?$/,
  /^(?:现在|目前)?(?:做|执行|跑|进行|处理)到(?:哪|哪儿|哪里|哪一步)了?$/,
  /^(?:现在|目前)?(?:怎么样了|什么情况|还在跑吗|在做什么)$/,
  /^(?:status|progress)(?: update)?$/,
  /^(?:what['’]s the (?:status|progress)|how(?:'s| is) it going|any (?:updates?|progress)|where are we)$/,
];

/** Only standalone controls. Mixed requests, quoted text and attachments are normal input. */
export function controlAction(input: string): ControlReply["action"] | undefined {
  if (input.length > 64) return;
  const text = input
    .trim()
    .toLowerCase()
    .replace(/[!。！.]+$/u, "")
    .trim();
  if (statusQuestions.some((pattern) => pattern.test(text.replace(/[?？]+$/u, "").trim()))) return "progress";
  if (
    /^(?:请|麻烦)?先?(?:暂停|等一下|等一等|稍等)(?:一下|执行|任务|吧)?$|^(?:please )?(?:pause|hold on)(?: the task)?$/.test(
      text,
    )
  )
    return "pause";
  if (/^请?(?:继续|恢复)(?:执行|任务|吧)?$|^(?:please )?(?:resume|continue)(?: the task)?$/.test(text))
    return "continue";
  if (
    /^(?:请|麻烦)?先?(?:停|停下|停下来|停止|取消|中止|终止)(?:一下|执行|当前任务|任务|吧|了)?$|^(?:别|不要)再?(?:继续|执行|测试|跑)了?$|^(?:please )?(?:stop|cancel|abort)(?: now| the task)?$/.test(
      text,
    )
  )
    return "cancel";
}
