// Owner-only content for /ai-architecture/. Served by /api/arch-notes only with
// the private key, so it never appears in the public page source.
export const PRIVATE = {
  talkTrack: "Most enterprises converge on the same pattern: governed data ingestion, RAG with permissions kept intact, an AI gateway for control and cost, then apps on top, with evals and audit throughout. At Astera, I'd expect the big difference to be how strictly design data is separated from everything else.",
  questions: {
    p1: [
      ["What does \"governed\" ingestion actually mean?", "Every source has an owner, a sensitivity label and an approval before we connect it. We take only what the use case needs, keep a record of what came in and when, and can remove a source cleanly."],
      ["How do you keep the index fresh?", "Scheduled syncs per source, plus deletes flowing through. If a document is removed or a person loses access, the index must reflect that quickly, or the AI answers from stale or forbidden content."],
    ],
    p2: [
      ["Why RAG instead of fine-tuning?", "RAG answers from current company documents and can respect who is allowed to see what. Fine-tuning bakes knowledge into the model: it goes stale and can't enforce per-person access. Fine-tuning is better for teaching a style or a narrow skill, not for company knowledge."],
      ["How do permissions stay intact?", "Each chunk keeps the access list of its source document. At question time we filter by the asker's identity before anything reaches the model, so the AI never sees what the person couldn't open themselves."],
      ["What goes wrong with RAG?", "Bad chunking, so the right passage isn't found; stale content; and the model answering confidently when retrieval found nothing. Fixes: test retrieval on its own, show sources with every answer, and let the model say \"I don't know\"."],
    ],
    p3: [
      ["Why have a gateway at all?", "One place to approve models, log every call, mask sensitive data, set limits per team and see cost. Without it every team wires up its own keys and nobody can answer \"what data went where\" or \"what are we spending\"."],
      ["How would you control cost?", "Route simple tasks to smaller models, cache repeated prompts, set budgets per team, and track cost per completed task, not just total spend."],
    ],
    p4: [
      ["Build or buy?", "Buy where the job is common and a vendor does it well, like meeting notes or coding help. Build where the workflow is specific to us or the data is too sensitive to send out. Both go through the same gateway and governance."],
      ["How do you get people to use it?", "Start from one painful task with a real team, keep a person in charge of the decision, find early fans who show peers, and measure use after 30 days, not just at launch."],
    ],
    p5: [
      ["How do you know the AI is right?", "A test set of real questions with known good answers, run before every change. Spot checks by people on live answers. Track how often users correct or reject the output."],
      ["What do you audit?", "Who asked, what data was retrieved, which model answered, what it said and what the person did with it. That's what security and legal will ask for after any incident."],
    ],
  },
  company: [
    ["Keep design data separate", "Chip designs and customer data are the crown jewels. Expect them to stay in a locked-down environment, possibly on-prem or with self-hosted models, never mixed into the general company index."],
    ["Export controls", "Some technical data can't go to certain countries or vendors. The gateway and ingestion rules need to know which data is controlled and which models and regions are allowed."],
    ["Two setups, one governance", "Engineering teams may use self-hosted or tightly scoped models; business teams use approved enterprise AI tools. Same gateway rules, logging and review across both."],
    ["How to say it", "\"I'd expect the separation of design data to drive most of the architecture decisions. I'd learn first how it's handled today before proposing anything.\""],
  ],
};
