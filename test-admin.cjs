require("dotenv").config();
const { PrismaClient } = require("@prisma/client");
const {
  AccessController,
  requireStaff,
} = require("./dist/modules/admin/access");
const assert = require("node:assert/strict");
const random = () => require("node:crypto").randomBytes(24).toString("hex");
async function test() {
  const schema = "staff_test_" + random().slice(0, 16);
  const url = new URL(process.env.DATABASE_URL);
  assert(["localhost", "127.0.0.1"].includes(url.hostname));
  url.searchParams.set("schema", schema);
  const db = new PrismaClient({ datasources: { db: { url: url.href } } });
  const root = new PrismaClient();
  await root.$executeRawUnsafe('CREATE SCHEMA "' + schema + '"');
  try {
    const controller = new AccessController(db);
    await require("./dist/modules/catalog-cms").initCmsTables(db);
    assert.equal(
      (await db.$queryRaw`select current_schema() as name`)[0].name,
      schema,
    );
    await controller.onModuleInit();
    const headers = {
      origin: process.env.ADMIN_ORIGIN || "http://localhost:3000",
    };
    const req = { headers, ip: "127.0.0.1" };
    const call = (action, data = {}) =>
      controller.access(
        req,
        { cookie: (k, v) => (headers.cookie = k + "=" + v), clearCookie: () => {} },
        { action, ...data },
      );
    const admin = {
      email: "owner@bnxmail.com",
      password: random(),
      name: "Owner",
      key: (process.env.ADMIN_SETUP_KEY = random()),
    };
    const finance = {
      email: "finance@bnxmail.com",
      password: random(),
      name: "Finance",
      role: "Executive",
      duties: ["Reconciliation"],
      department: "Finance",
      pages: ["Staff", "KYC"],
      status: "Active",
    };
    await call("setup", admin);
    await assert.rejects(call("setup", admin));
    await call("login", admin);
    const session = headers.cookie;
    const owner = (await call("session")).user;
    assert.equal(Object.keys(owner.labels).length, 20);
    assert.equal(new Set(owner.pages).size, 23);
    await assert.rejects(call("save", { ...finance, email: admin.email }));
    await call("save", { ...finance, create: true });
    const assignment = {
      page: "Finance",
      duty: "Reconciliation",
      owner: finance.email,
      title: "Check transaction",
    };
    await assert.rejects(
      call("assignWork", { ...assignment, duty: "GST reporting" }),
    );
    const queue = await call("assignWork", assignment);
    const task = queue.tasks[0];
    assert.equal(task.stage, "Assigned");
    await call("login", finance);
    await assert.rejects(requireStaff(db, req, "Finance"));
    const password = random();
    await call("password", { old: finance.password, password });
    await call("login", { ...finance, password });
    await requireStaff(db, req, "Finance");
    assert.deepEqual((await call("work", { page: "Finance" })).allowed, [
      "Reconciliation",
    ]);
    await assert.rejects(call("work", { page: "HR" }));
    await assert.rejects(call("assignWork", assignment));
    const move = (stage) =>
      call("moveWork", { page: "Finance", id: task.id, stage });
    await move("Assigned");
    await move("In progress");
    await assert.rejects(move("In review"));
    assert.deepEqual((await call("session")).user.pages, ["Finance"]);
    assert.equal(
      (await call("workspace", { page: "Finance" })).department,
      "Finance",
    );
    for (const page of Object.keys(owner.labels)) {
      if (page !== "Finance")
        await assert.rejects(
          call("workspace", { page }),
          (e) => e.getStatus() === 403,
        );
    }
    await assert.rejects(requireStaff(db, req, "KYC"));
    await assert.rejects(call("list"));
    await assert.rejects(requireStaff(db, req, "Finance", false, "lead"));
    const adminApi =
      new (require("./dist/modules/admin/admin.controller").AdminController)(
        db,
      );
    await assert.rejects(adminApi.getAuditLogs(req));
    const prev = headers.cookie;
    await call("login", { ...finance, password });
    const fresh = headers.cookie;
    headers.cookie = prev;
    await assert.rejects(call("session"));
    headers.cookie = fresh;
    await call("activity");
    await db.$executeRaw`UPDATE placee_staff SET last_activity=now()-interval '16 minutes' WHERE email=${finance.email}`;
    if (require("./dist/modules/admin/session-policy").localStaffSession()) {
      const result = await call("session");
      assert.equal(result.persistent, true);
      assert.deepEqual(result.user.pages, ["Finance"]);
      await call("activity");
      await call("logout");
    }
    await assert.rejects(call("session"));
    await assert.rejects(call("activity"));
    await call("login", { ...finance, password });
    const { code } = require("./dist/modules/admin/otp");
    assert.equal(code("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 1), "287082");
    const { seed } = await call("enroll", { password });
    const t = Math.floor(Date.now() / 30000);
    const { recovery } = await call("enroll", {
      password,
      seed,
      otp: code(seed, t - 1),
    });
    await assert.rejects(call("login", { ...finance, password }));
    await call("login", { ...finance, password, otp: code(seed, t) });
    await assert.rejects(
      call("login", { ...finance, password, otp: code(seed, t) }),
    );
    await call("login", { ...finance, password, otp: recovery });
    assert.equal((await call("session")).user.mfa, false);
    const old = headers.cookie;
    headers.cookie = session;
    assert.equal((await move("In review")).tasks[0].stage, "Completed");
    assert.equal((await call("list")).staff.length, 2);
    assert(
      (await adminApi.getAuditLogs(req)).some(
        (e) => e.event === "login" && e.ip === "127.0.0.1",
      ),
    );
    await call("save", { ...finance, password: "", status: "Suspended" });
    headers.cookie = old;
    await assert.rejects(call("session"));
    await assert.rejects(call("directory"));
    headers.cookie = session;
    const lead = {
      ...finance,
      email: "lead@bnxmail.com",
      role: "Team Leader",
      create: true,
    };
    await call("save", lead);
    const report = { ...finance, password: "", supervisor: lead.email };
    await assert.rejects(call("save", { ...report, team: "Other" }));
    await assert.rejects(
      call("save", { ...report, department: "HR", duties: null }),
    );
    await call("save", report);
    assert((await call("directory")).some((p) => p.manager));
    const peer = { ...finance, email: "peer@bnxmail.com", create: true };
    await call("save", peer);
    await call("login", lead);
    const newPass = random();
    await call("password", { old: lead.password, password: newPass });
    await call("login", { ...lead, password: newPass });
    const leadSession = headers.cookie;
    const leadId = (await call("session")).user.employeeId;
    headers.cookie = session;
    const hr = {
      ...finance,
      department: "HR",
      duties: ["Onboarding"],
      role: "Manager",
      email: "hr@bnxmail.com",
      create: true,
    };
    await call("save", hr);
    await call("login", hr);
    const hrPass = random();
    await call("password", { old: hr.password, password: hrPass });
    await call("login", { ...hr, password: hrPass });
    const hrSession = headers.cookie;
    await call("login", { ...finance, password });
    const time = new (require("./dist/modules/admin/time").TimeController)(db);
    const run = (cookie, action, body = {}) =>
      time.run({ headers: { ...headers, cookie } }, { action, ...body });
    const worker = headers.cookie;
    const { me: employee, today } = await run(worker, "view");
    const day = (n) =>
      new Date(Date.parse(today) + 86400000 * n).toISOString().slice(0, 10);
    await assert.rejects(
      run(hrSession, "view", { employee }),
      (e) => e.getStatus() === 403,
    );
    await assert.rejects(
      run(worker, "view", { employee: leadId }),
      (e) => e.getStatus() === 403,
    );
    const original = (await run(session, "view")).policy;
    const policy = {
      revision: original.revision,
      grace: 10,
      unscheduled: false,
    };
    await assert.rejects(
      run(worker, "policy", { ...policy, role: "Super Admin" }),
    );
    await assert.rejects(run(leadSession, "policy", policy));
    await assert.rejects(run(session, "policy", { ...policy, grace: -1 }));
    await run(session, "policy", policy);
    await assert.rejects(run(session, "policy", policy));
    await controller.onModuleInit();
    assert.equal((await run(worker, "view")).policy.grace, 10);
    await assert.rejects(run(worker, "in", { unscheduled: true }));
    const shift = { employee, day: today, starts: "09:00", ends: "18:00" };
    await assert.rejects(run(worker, "shift", shift));
    await run(leadSession, "shift", shift);
    const clicks = await Promise.allSettled([
      run(worker, "in"),
      run(worker, "in"),
    ]);
    assert.equal(clicks.filter((x) => x.status === "fulfilled").length, 1);
    await assert.rejects(run(leadSession, "clear", shift));
    await run(session, "policy", {
      ...original,
      revision: policy.revision + 1,
    });
    await run(worker, "out");
    assert.equal((await run(worker, "view")).days[0].grace, 10);
    console.log("Attendance policy checks passed");
    assert.equal((await run(worker, "view")).days[0].minutes, 0);
    await assert.rejects(run(worker, "out"));
    await run(leadSession, "shift", {
      ...shift,
      day: day(1),
      starts: "22:00",
      ends: "06:00",
    });
    await assert.rejects(
      run(leadSession, "shift", { ...shift, day: day(2), starts: "05:00" }),
    );
    const leave = { start: day(1), finish: day(2), kind: "Annual" };
    await run(worker, "apply", leave);
    await assert.rejects(run(worker, "apply", leave));
    const view = await run(leadSession, "view", { employee });
    const id = view.leaves[0].id;
    await assert.rejects(run(worker, "Approved", { employee, id }));
    await run(leadSession, "Approved", { employee, id });
    await assert.rejects(run(leadSession, "Declined", { employee, id }));
    await assert.rejects(run(leadSession, "shift", { ...shift, day: day(1) }));
    assert.equal((await run(worker, "view")).days.length, 1);
    await run(worker, "apply", { ...leave, start: day(3), finish: day(3) });
    await run(worker, "Withdrawn", {
      id: (await run(worker, "view")).leaves[0].id,
    });
    headers.cookie = hrSession;
    console.log("Attendance, shift and leave checks passed");
    await assert.rejects(
      call("performance", { employee, role: "Super Admin" }),
    );
    headers.cookie = worker;
    const period = (await call("performance")).month;
    const assessment = { period, summary: "Completed assigned work" };
    await assert.rejects(
      call("submitReview", { ...assessment, period: "2099-12" }),
    );
    await assert.rejects(
      call("submitReview", { ...assessment, employee: leadId }),
    );
    const submitted = (await call("submitReview", assessment)).reviews[0];
    await assert.rejects(call("submitReview", assessment));
    const reviewBody = {
      employee,
      id: submitted.id,
      feedback: "Good follow-up",
      goal: "Document handovers",
    };
    await assert.rejects(call("giveFeedback", reviewBody));
    await assert.rejects(call("ackReview", reviewBody));
    headers.cookie = leadSession;
    assert.equal(
      (await call("performance", { employee })).reviews[0].summary,
      assessment.summary,
    );
    await assert.rejects(call("giveFeedback", { ...reviewBody, goal: " " }));
    await call("giveFeedback", reviewBody);
    await assert.rejects(call("giveFeedback", reviewBody));
    await assert.rejects(call("ackReview", reviewBody));
    headers.cookie = worker;
    assert((await call("ackReview", reviewBody)).reviews[0].acknowledged);
    await assert.rejects(call("ackReview", reviewBody));
    headers.cookie = hrSession;
    headers.cookie = session;
    await controller.onModuleInit();
    assert.equal(
      (await call("performance", { employee })).reviews[0].goal,
      reviewBody.goal,
    );
    headers.cookie = hrSession;
    console.log("Performance review checks passed");
    assert((await call("directory")).find((p) => p.id === leadId).canReview);
    await require("./test-documents.cjs")(
      db,
      session,
      leadSession,
      leadId,
      owner.employeeId,
      hrSession,
    );
    assert.equal(
      (await call("directory")).find((p) => p.id === leadId).onboarding,
      "Complete",
    );
    headers.cookie = leadSession;

    await assert.rejects(call("directory"));
    await call("assignWork", assignment);
    await assert.rejects(
      call("assignWork", { ...assignment, owner: peer.email }),
    );
    headers.cookie = session;
    await call("save", {
      ...lead,
      create: false,
      password: "",
      status: "Suspended",
    });
    assert.equal(
      (await call("list")).staff.find((s) => s.email === finance.email)
        .supervisor,
      null,
    );
    headers.cookie = leadSession;
    await assert.rejects(call("work", { page: "Finance" }));

    {
      headers.cookie = session;
      await call("createDivision", { name: "Treasury" });
      await assert.rejects(call("createDivision", { name: "treasury" }));
      const { divisions } = await call("list");
      const id = (name) =>
        divisions.find((d) => d.department === "Finance" && d.name === name).id;
      const manager = {
        ...peer,
        email: "purchase.manager@bnxmail.com",
        role: "Division Manager",
        divisionId: id("Purchase Accounts"),
        team: "Shared",
        designation: "Accountant",
        password: random(),
      };
      const clerk = {
        ...manager,
        email: "clerk@bnxmail.com",
        role: "Executive",
        supervisor: manager.email,
        password: random(),
      };
      const sales = {
        ...clerk,
        email: "sales@bnxmail.com",
        divisionId: id("Sales Accounts"),
        supervisor: null,
        password: random(),
      };
      await call("save", manager);
      await assert.rejects(
        call("save", {
          ...manager,
          create: false,
          password: "",
          supervisor: manager.email,
        }),
      );
      await assert.rejects(
        call("save", { ...sales, supervisor: manager.email }),
      );
      await call("save", clerk);
      await call("save", sales);
      const sibling = (
        await call("assignWork", { ...assignment, owner: sales.email })
      ).tasks[0];
      await db.$executeRaw`UPDATE placee_staff SET role='Admin' WHERE email=${sales.email}`;
      await controller.onModuleInit();
      assert.equal(
        (await call("list")).staff.find((s) => s.email === sales.email).role,
        "Admin",
      );
      await call("save", { ...sales, create: false, password: "" });
      assert.equal(
        (await call("list")).staff.find((s) => s.email === manager.email)
          .divisionId,
        manager.divisionId,
      );
      const passwords = new Map();
      const signIn = async (person) => {
        await call("login", person);
        const password = random();
        passwords.set(person.email, password);
        await call("password", { old: person.password, password });
        await call("login", { ...person, password });
        return headers.cookie;
      };
      const managerSession = await signIn(manager);
      const fake = {
        page: "Finance",
        role: "Super Admin",
        divisionId: sales.divisionId,
      };
      assert.equal((await call("work", fake)).tasks.length, 0);
      assert.equal((await call("workspace", fake)).active, 2);
      await assert.rejects(call("createDivision", { name: "Invalid" }));
      await assert.rejects(
        call("assignWork", { ...assignment, owner: sales.email }),
      );
      await assert.rejects(
        call("moveWork", { ...fake, id: sibling.id, stage: "Assigned" }),
      );
      const own = (
        await call("assignWork", { ...assignment, owner: clerk.email })
      ).tasks[0];
      for (const stage of ["Assigned", "In progress"])
        await call("moveWork", { ...fake, id: own.id, stage });
      await assert.rejects(
        call("moveWork", { ...fake, id: own.id, stage: "In review" }),
      );
      const clerkSession = await signIn(clerk);
      assert.equal((await call("work", fake)).tasks.length, 1);
      headers.cookie = session;
      await call("save", {
        ...clerk,
        create: false,
        password: "",
        divisionId: sales.divisionId,
        supervisor: null,
      });
      headers.cookie = clerkSession;
      await assert.rejects(call("session"));
      await call("login", { ...clerk, password: passwords.get(clerk.email) });
      assert.deepEqual((await call("work", fake)).tasks, []);
      headers.cookie = managerSession;
      assert.equal((await call("work", fake)).tasks.length, 0);
      headers.cookie = session;
      await call("save", {
        ...manager,
        create: false,
        password: "",
        divisionId: sales.divisionId,
      });
      headers.cookie = managerSession;
      await assert.rejects(call("session"));

      headers.cookie = session;
      await call("createDivision", {
        department: "Logistics",
        name: "Dispatch",
      });
      const dispatch = (await call("list")).divisions.find(
        (d) => d.department === "Logistics" && d.name === "Dispatch",
      );
      const ops = {
        ...manager,
        department: "Logistics",
        divisionId: dispatch.id,
        duties: ["Pickup"],
        email: "dispatch@bnxmail.com",
        password: random(),
      };
      await call("save", ops);
      const delegated = {
        ...peer,
        role: "Admin",
        delegated: ["Logistics"],
        email: "delegated@bnxmail.com",
        password: random(),
      };
      await call("save", delegated);
      await controller.onModuleInit();
      const active = await signIn(delegated);
      assert.deepEqual((await call("session")).user.pages, [
        "Pickups",
        "Finance",
      ]);
      await call("work", { page: "Finance" });
      await assert.rejects(call("work", { page: "HR", role: "Super Admin" }));
      await assert.rejects(call("save", { ...ops, role: "Super Admin" }));
      await assert.rejects(call("list"));
      await assert.rejects(requireStaff(db, req, "Pickups"));
      const pickup = {
        page: "Pickups",
        duty: "Pickup",
        title: "Check allocation",
        owner: ops.email,
      };
      const item = (await call("assignWork", pickup)).tasks[0];
      const opsCookie = await signIn(ops);
      for (const stage of ["Assigned", "In progress"])
        await call("moveWork", { page: "Pickups", id: item.id, stage });
      await assert.rejects(
        call("moveWork", { page: "Pickups", id: item.id, stage: "In review" }),
      );
      headers.cookie = active;
      const review = {
        page: "Pickups",
        id: item.id,
        stage: "In review",
        feedback: "Verify quantity",
      };
      assert.equal(
        (await call("returnWork", review)).tasks[0].feedback,
        review.feedback,
      );
      headers.cookie = opsCookie;
      await call("moveWork", { ...review, stage: "In progress" });
      headers.cookie = active;
      await assert.rejects(call("exportWork", pickup));
      await assert.rejects(call("deleteWork", review));
      assert.equal(
        (
          await call("moveWork", {
            page: "Pickups",
            id: item.id,
            stage: "In review",
          })
        ).tasks[0].stage,
        "Completed",
      );
      headers.cookie = session;
      await call("save", {
        ...delegated,
        create: false,
        password: "",
        delegated: [],
      });
      headers.cookie = active;
      await assert.rejects(call("session"));
      headers.cookie = session;
      const fresh = (await call("assignWork", pickup)).tasks.find(
        (t) => t.stage === "Assigned",
      );
      const change = { page: "Pickups", id: fresh.id, title: "Recheck" };
      await call("save", {
        ...delegated,
        create: false,
        password: "",
        taskActions: ["View", "Approve"],
      });
      await call("login", {
        ...delegated,
        password: passwords.get(delegated.email),
      });
      for (const action of [
        "editWork",
        "deleteWork",
        "exportWork",
        "moveWork",
        "assignWork",
      ])
        await assert.rejects(
          call(action, {
            ...pickup,
            ...change,
            stage: "Assigned",
            taskActions: ["Edit", "Create", "Export", "Delete"],
          }),
        );
      headers.cookie = session;
      await call("editWork", change);
      assert(
        (await call("exportWork", change)).tasks.some(
          (t) => t.title === change.title,
        ),
      );
      assert(
        !(await call("deleteWork", change)).tasks.some(
          (t) => t.id === fresh.id,
        ),
      );
      await assert.rejects(call("moveWork", { ...change, stage: "Assigned" }));
      const temp = {
        ...delegated,
        password: "",
        create: false,
        department: "Logistics",
        divisionId: dispatch.id,
        delegated: ["Finance"],
        taskActions: ["View"],
        approvalHours: 1,
      };
      await assert.rejects(call("save", { ...temp, approvalHours: -1 }));
      await assert.rejects(call("save", { ...temp, limited: true }));
      await call("save", temp);
      const pending = (await call("assignWork", pickup)).tasks.find(
        (t) => t.stage === "Assigned",
      );
      const decision = { page: "Pickups", id: pending.id, stage: "In review" };
      for (const stage of ["Assigned", "In progress"])
        await call("moveWork", { ...decision, stage });
      await call("login", {
        ...delegated,
        password: passwords.get(delegated.email),
      });
      assert((await call("work", pickup)).approvalUntil);
      assert.equal(
        (await call("work", { page: "Finance" })).approvalUntil,
        null,
      );
      await call("returnWork", { ...decision, feedback: "Confirm receipt" });
      const tempCookie = headers.cookie;
      headers.cookie = session;
      await call("moveWork", { ...decision, stage: "In progress" });
      await db.$executeRaw`UPDATE placee_staff SET approval_until=now()-interval '1 minute' WHERE email=${temp.email}`;
      headers.cookie = tempCookie;
      await assert.rejects(
        call("moveWork", { ...decision, approvalHours: 24 }),
      );
      assert.equal((await call("work", pickup)).approvalUntil, null);
      headers.cookie = session;
      const leaving = {
        ...peer,
        email: "leaving@bnxmail.com",
        password: random(),
      };
      await call("save", leaving);
      const departing = await signIn(leaving);
      const exit = { employee: (await call("session")).user.employeeId };
      await assert.rejects(call("startExit", exit));
      headers.cookie = hrSession;
      await assert.rejects(call("startExit", exit));
      headers.cookie = session;
      await call("startExit", exit);
      const firstExit = {
        ...exit,
        request: (await call("exitInfo", exit)).request,
      };
      await assert.rejects(call("finishExit", firstExit));
      await call("cancelExit", firstExit);
      const reviewer = {
        ...hr,
        email: "hr.exit@bnxmail.com",
        password: random(),
        duties: ["Offboarding"],
      };
      await call("save", reviewer);
      const hrExit = await signIn(reviewer);
      await assert.rejects(call("startExit", { employee: owner.employeeId }));
      await assert.rejects(
        call("startExit", {
          employee: (await call("session")).user.employeeId,
        }),
      );
      await call("startExit", exit);
      const ticket = {
        ...exit,
        request: (await call("exitInfo", exit)).request,
      };
      await assert.rejects(call("startExit", exit));
      await assert.rejects(call("finishExit", ticket));
      headers.cookie = session;
      await assert.rejects(call("finishExit", firstExit));
      const blocker = (
        await call("assignWork", { ...assignment, owner: leaving.email })
      ).tasks.find((t) => t.owner === leaving.email);
      assert.equal((await call("exitInfo", exit)).checks.tasks, 1);
      await assert.rejects(call("finishExit", ticket));
      await call("deleteWork", { page: "Finance", id: blocker.id });
      await controller.onModuleInit();
      await call("finishExit", ticket);
      await assert.rejects(call("finishExit", ticket));
      assert.equal(
        (await call("directory")).find((s) => s.id === exit.employee).status,
        "Inactive",
      );
      headers.cookie = departing;
      await assert.rejects(call("session"));
      await assert.rejects(
        call("login", { ...leaving, password: passwords.get(leaving.email) }),
      );
      headers.cookie = session;
      const maker = {
        ...manager,
        email: "payroll.maker@bnxmail.com",
        divisionId: id("Payroll"),
        payrollMaker: true,
        password: random(),
      };
      await assert.rejects(
        call("save", { ...maker, divisionId: id("Sales Accounts") }),
      );
      await call("save", maker);
      const makerCookie = await signIn(maker);
      const month = (await call("payroll", { employee })).period;
      const draft = {
        employee,
        period: month,
        gross: "12345.67",
        deductions: "45.05",
        revision: 0,
      };
      await assert.rejects(
        call("draftPay", {
          ...draft,
          employee: (await call("session")).user.employeeId,
        }),
      );
      await assert.rejects(call("draftPay", { ...draft, gross: "1.999" }));
      await assert.rejects(call("draftPay", { ...draft, gross: "1" }));
      await assert.rejects(call("draftPay", { ...draft, period: "2099-01" }));
      assert.equal((await call("draftPay", draft)).row.net, "1230062");
      await assert.rejects(call("draftPay", draft));
      headers.cookie = worker;
      assert.equal((await call("payroll", { period: month })).row, null);
      headers.cookie = makerCookie;
      const decisionPay = { employee, period: month, revision: 1 };
      await assert.rejects(call("approvePay", decisionPay));
      headers.cookie = hrSession;
      await assert.rejects(call("payroll", { employee, payrollMaker: true }));
      headers.cookie = session;
      const first = month + "-01";
      await db.$executeRaw`INSERT INTO staff_days(employee,day,arrived,left_at) VALUES(${employee},${first}::date,${first}::date+time '08:00',${first}::date+time '16:00')`;
      await assert.rejects(call("approvePay", decisionPay));
      await call("returnPay", { ...decisionPay, reason: "Check source" });
      headers.cookie = makerCookie;
      await call("draftPay", { ...draft, revision: 1 });
      headers.cookie = session;
      await assert.rejects(call("approvePay", decisionPay));
      const approval = { ...decisionPay, revision: 2 };
      await controller.onModuleInit();
      assert.equal((await call("approvePay", approval)).row.state, "Approved");
      await assert.rejects(call("approvePay", approval));
      headers.cookie = worker;
      const statement = await call("payroll", { period: month });
      assert.equal(statement.row.net, "1230062");
      assert.equal(statement.row.attendance.minutes, 480);
      assert.deepEqual(statement.people, []);
      await assert.rejects(call("payroll", { employee: leadId }));
      await assert.rejects(call("customers", { role: "Super Admin" }));
      await assert.rejects(call("customerOrders", { customer: "buyer" }));
      headers.cookie = session;
      await db.$executeRaw`CREATE TABLE "User"(id text PRIMARY KEY,name text,email text,role text,"isActive" boolean DEFAULT true,"createdAt" timestamp DEFAULT now())`;
      await db.$executeRaw`CREATE TABLE "Order"(id text PRIMARY KEY,"buyerId" text,channel text,status text,"createdAt" timestamp DEFAULT now())`;
      await db.$executeRaw`CREATE TABLE "CheckoutReceipt"("orderId" text UNIQUE,receipt jsonb)`;
      await db.$executeRaw`INSERT INTO "User"(id,name,email,role) VALUES('buyer','Sample buyer','sample@example.invalid','B2C_BUYER'),('seller','Sample seller','s@example.invalid','SELLER'),('internal','Internal','i@example.invalid','ADMIN_STAFF')`;
      await db.$executeRaw`INSERT INTO "Order"(id,"buyerId",channel,status) VALUES('a','buyer','B2C','DELIVERED'),('b','buyer','B2C','PACKED'),('c','buyer','B2C','NEW_ORDER'),('d','seller','B2B','NEW_ORDER')`;
      await db.$executeRaw`INSERT INTO "CheckoutReceipt" VALUES('a','{"storefront":"Retail"}'),('b','{"storefront":"Business B2C"}')`;
      await db.$executeRaw`ALTER TABLE "User" ADD COLUMN "updatedAt" timestamp`;
      await db.$executeRaw`CREATE TABLE "BusinessAccount" ("userId" text)`;
      await db.$executeRaw`UPDATE "User" SET email='vinoth-local@1placee.invalid' WHERE id='buyer'`;
      const custMgr = {
        ...hr,
        department: "Customers",
        duties: ["Account changes"],
        email: "customers@bnxmail.com",
        password: random(),
      };
      await call("save", custMgr);
      assert.equal((await call("customers")).rows.length, 2);
      const customerSession = await signIn(custMgr);
      assert(
        (await call("workspace", { page: "Customers" })).canBrowseCustomers,
      );
      const result = await call("customers", {
        store: "Retail",
        search: "sample",
        status: "Active",
      });
      assert.equal(result.rows.length, 1);
      const customer = result.rows[0];
      assert.equal(customer.total, 3);
      assert.equal(customer.retail, 1);
      assert.equal(customer.business, 1);
      assert(customer.demo && !("email" in customer));
      assert.equal(
        (await call("customers", { store: "Business B2B" })).rows[0].bulk,
        1,
      );
      assert.equal(
        (await call("customers", { store: "Unattributed" })).rows.length,
        1,
      );
      assert.equal(
        (await call("customerOrders", { customer: "buyer" })).length,
        3,
      );
      await assert.rejects(call("customers", { page: 0 }));
      const suspend = {
        customer: "buyer",
        active: false,
        reason: "Account security",
      };
      await assert.rejects(
        call("requestCustomerChange", { ...suspend, customer: "seller" }),
      );
      await assert.rejects(
        call("requestCustomerChange", { ...suspend, customer: "internal" }),
      );
      await call("requestCustomerChange", suspend);
      await assert.rejects(call("requestCustomerChange", suspend));
      const pendingCustomer = async () =>
        (await call("customers", { status: "Pending" })).rows[0];
      const approvalCustomer = {
        customer: "buyer",
        request: (await pendingCustomer()).request,
      };
      await assert.rejects(call("approveCustomerChange", approvalCustomer));
      headers.cookie = session;
      await call("approveCustomerChange", approvalCustomer);
      await assert.rejects(call("approveCustomerChange", approvalCustomer));
      const catalog =
        new (require("./dist/modules/catalog.controller").CatalogController)(
          db,
        );
      for (const origin of ["http://localhost:3003", "http://localhost:3000"]) {
        await assert.rejects(
          catalog.checkout(
            { items: [{ id: "sample", quantity: 1 }], profile: "vinoth" },
            origin,
          ),
          (e) => e.getStatus() === 403,
        );
      }
      const restore = { ...suspend, active: true, reason: "Review cleared" };
      await call("requestCustomerChange", restore);
      const ownRequest = {
        customer: "buyer",
        request: (await pendingCustomer()).request,
      };
      await assert.rejects(call("approveCustomerChange", ownRequest));
      await call("rejectCustomerChange", ownRequest);
      headers.cookie = customerSession;
      await call("requestCustomerChange", restore);
      headers.cookie = session;
      await call("approveCustomerChange", {
        customer: "buyer",
        request: (await pendingCustomer()).request,
      });
      assert((await call("customers", { search: "buyer" })).rows[0].isActive);
      console.log("Customer suspension and reactivation checks passed");
      await db.$executeRaw`INSERT INTO "User"(id,name,email,role) SELECT 'test-'||n,'Sample','fixture-'||n||'@example.invalid','B2C_BUYER' FROM generate_series(1,20) n`;
      assert((await call("customers")).more);
      assert.equal((await call("customers", { page: 2 })).rows.length, 2);
      headers.cookie = session;
      await call("save", {
        ...custMgr,
        create: false,
        password: "",
        duties: ["Address issues"],
      });
      await call("login", {
        ...custMgr,
        password: passwords.get(custMgr.email),
      });
      await assert.rejects(call("customers"));
      await assert.rejects(adminApi.getKyc(req, {}));
      headers.cookie = session;
      await db.$executeRaw`CREATE TYPE "KycStatus" AS ENUM ('PENDING','APPROVED','REJECTED','REUPLOAD_REQUESTED')`;
      await db.$executeRaw`ALTER TABLE "BusinessAccount" ADD COLUMN id text PRIMARY KEY, ADD COLUMN "companyName" text, ADD COLUMN city text, ADD COLUMN gstin text, ADD COLUMN pan text, ADD COLUMN "kycStatus" "KycStatus" DEFAULT 'PENDING'`;
      await db.$executeRaw`INSERT INTO "User"(id,name,email,role) VALUES('fixture','Review fixture','fixture@example.test','B2B_BUYER')`;
      await db.$executeRaw`INSERT INTO "BusinessAccount"(id,"userId","companyName",city,gstin,pan) VALUES('case','fixture','Sample firm','Test city','fixture-tax-value','fixture-pan-value'),('demo','seller','Demo','Test city','LOCAL-TEST','LOCAL-DEMO')`;
      const queue = () => adminApi.getKyc(req, { status: "ALL" });
      const current = async () =>
        (await queue()).rows.find((r) => r.id === "case");
      const entry = await current();
      assert(!JSON.stringify(entry).includes("fixture-"));
      const approveKyc = {
        status: "APPROVED",
        checked: true,
        reference: "CASE-test1",
        version: entry.version,
      };
      await assert.rejects(
        adminApi.updateKyc(req, "demo", {
          ...approveKyc,
          version: (await queue()).rows.find((r) => r.demo).version,
        }),
      );
      await assert.rejects(
        adminApi.updateKyc(req, "case", { ...approveKyc, checked: false }),
      );
      await assert.rejects(
        adminApi.updateKyc(req, "case", {
          status: "REJECTED",
          version: entry.version,
        }),
      );
      const verifier = {
        ...hr,
        email: "verification@bnxmail.com",
        department: "Business KYC",
        duties: ["Document checks"],
        password: random(),
      };
      await call("save", verifier);
      await signIn(verifier);
      assert.equal((await queue()).permissions.review, false);
      await assert.rejects(adminApi.updateKyc(req, "case", approveKyc));
      headers.cookie = session;
      await adminApi.updateKyc(req, "case", {
        status: "REUPLOAD_REQUESTED",
        version: entry.version,
        reason: "Missing evidence",
      });
      assert.equal((await current()).reason, "Missing evidence");
      await adminApi.updateKyc(req, "case", {
        status: "PENDING",
        version: (await current()).version,
      });
      await assert.rejects(adminApi.updateKyc(req, "case", approveKyc));
      await adminApi.updateKyc(req, "case", {
        ...approveKyc,
        version: (await current()).version,
      });
      assert.equal((await current()).status, "APPROVED");
      await db.$executeRaw`CREATE TABLE "Product"(id text PRIMARY KEY,"sellerId" text,title text,stock int,channel text,category text,"isApproved" boolean,"isSuppressed" boolean,"listingDetails" jsonb,"createdAt" timestamp DEFAULT now())`;
      await db.$executeRaw`INSERT INTO "Product" VALUES('sku','case','Sample',1,'B2C','Test',true,false,'{"inclusivePaise":100,"gstBasisPoints":0,"images":[]}',now())`;
      await db.$executeRaw`CREATE TABLE "StoreCampaign"(id text PRIMARY KEY,"productId" text,kind text,label text,terms text,expires timestamp,approved boolean)`;
      await db.$executeRaw`INSERT INTO "StoreCampaign" VALUES('campaign','sku','ad','Sample','',now()+interval '1 day',true)`;
      assert.equal((await adminApi.campaigns())[0].eligible, false);
      const getSeller = async () =>
        (await call("sellers", { search: "case" })).rows[0];
      assert.equal((await catalog.list()).length, 0);
      const approveSeller = {
        ...(await getSeller()),
        state: "Approved",
        checked: true,
      };
      await assert.rejects(
        call("sellerDecision", { ...approveSeller, checked: false }),
      );
      await assert.rejects(
        call("sellerDecision", { ...approveSeller, id: "demo" }),
      );
      headers.cookie = hrSession;
      await assert.rejects(call("sellers"));
      await assert.rejects(call("sellerDecision", approveSeller));
      headers.cookie = session;
      const registrar = {
        ...hr,
        department: "Seller",
        email: "registration@bnxmail.com",
        duties: ["Registration"],
        password: random(),
      };
      await call("save", registrar);
      await signIn(registrar);
      await call("sellerDecision", approveSeller);
      await assert.rejects(call("sellerDecision", approveSeller));
      await controller.onModuleInit();
      assert.equal((await catalog.list()).length, 1);
      assert.equal((await adminApi.campaigns())[0].eligible, true);
      await db.$executeRaw`UPDATE "Product" SET "listingDetails"=jsonb_set("listingDetails",'{images}','[{"type":"image/jpeg","data":"YQ=="}]') WHERE id='sku'`;
      assert(await catalog.image("sku"));
      const { activeTerm } = require("./dist/modules/admin/subscriptions");
      const b2b =
        new (require("./dist/modules/b2b/b2b.controller").B2BController)(db);
      await assert.rejects(b2b.listCorporateClients(req));
      await assert.rejects(b2b.listRfqs(req));
      await assert.rejects(
        b2b.updateCreditLimit(req, "case", { creditLimit: 100 }),
      );
      await assert.rejects(call("subscriptions"));
      const sellerSession = headers.cookie;
      headers.cookie = session;
      const plans = () => call("subscriptions", { search: "case" });
      assert.equal((await plans()).plans.length, 4);
      const config = {
        tier: "Silver",
        revision: 0,
        price: "100.05",
        days: 30,
        leads: 5,
        listings: 7,
        priority: false,
        enabled: true,
      };
      const activate = {
        tier: "Silver",
        revision: 1,
        account: "case",
        version: 0,
      };
      await assert.rejects(call("activatePlan", activate));
      await assert.rejects(call("savePlan", { ...config, price: "1.999" }));
      await call("savePlan", config);
      await assert.rejects(call("savePlan", config));
      await assert.rejects(
        call("activatePlan", { ...activate, account: "demo" }),
      );
      const subManager = {
        ...hr,
        email: "plans@bnxmail.com",
        department: "Subscriptions",
        duties: ["Plan activation"],
        password: random(),
      };
      await call("save", subManager);
      await signIn(subManager);
      await assert.rejects(call("savePlan", { ...config, revision: 1 }));
      await call("activatePlan", activate);
      await assert.rejects(call("activatePlan", activate));
      const firstTerm = await activeTerm(db, "case");
      assert.equal(firstTerm.leads, 5);
      assert.equal((await plans()).accounts[0].price, "10005");
      const planSession = headers.cookie;
      const rfq = (action, body = {}) =>
        b2b.rfq(
          { ...req, socket: { remoteAddress: "127.0.0.1" } },
          { ...body, action },
        );
      await assert.rejects(rfq("issue", { id: "case" }));
      headers.cookie = session;
      await db.$executeRaw`CREATE TABLE "RfqRequest"(id text PRIMARY KEY,"buyerId" text,title text,quantity int,"targetValue" int,status text,"createdAt" timestamp)`;
      await db.$executeRaw`INSERT INTO "User"(id,name,email,role) VALUES('purchaser','Test firm','purchaser@example.test','B2B_BUYER')`;
      await db.$executeRaw`INSERT INTO "BusinessAccount"(id,"userId","companyName",city,gstin,pan,"kycStatus") VALUES('purchasing','purchaser','Test purchasing','Test','test-firm','test-company','APPROVED')`;
      const connect = async (id) => {
        const { code } = await rfq("issue", { id });
        const auth = await rfq("connect", { code });
        await assert.rejects(rfq("connect", { code }));
        return auth.session;
      };
      await assert.rejects(connect("demo"));
      const buyerAuth = await connect("purchasing"),
        supplier = await connect("case");
      const inquiry = {
        session: buyerAuth,
        title: "Supplies",
        quantity: 12,
        category: "Test",
        unit: "Pieces",
        details: "Plain",
        price: "20.50",
        key: random(),
      };
      const sent = await rfq("create", inquiry);
      assert.equal((await rfq("create", inquiry)).id, sent.id);
      await assert.rejects(rfq("release", sent));
      await db.$executeRaw`INSERT INTO "Product"(id,"sellerId",category,channel,"isApproved","isSuppressed") VALUES('bulk','case','Test','B2B',true,false)`;
      assert.equal((await rfq("release", sent)).count, 1);
      await assert.rejects(rfq("release", sent));
      const ownInquiry = await rfq("create", {
        ...inquiry,
        key: random(),
        session: supplier,
      });
      await assert.rejects(rfq("release", ownInquiry));
      const inbox = (session) => rfq("inbox", { session });
      assert.equal((await inbox(supplier)).threads.length, 1);
      assert.equal((await inbox(buyerAuth)).threads.length, 0);
      const quote = {
        ...sent,
        seller: "case",
        session: supplier,
        revision: 0,
        price: "20.25",
      };
      await assert.rejects(rfq("offer", { ...quote, session: buyerAuth }));
      await rfq("offer", quote);
      await assert.rejects(rfq("offer", quote));
      const offer = (await inbox(buyerAuth)).threads[0];
      assert.equal(offer.price, 2025);
      await rfq("offer", {
        ...quote,
        session: buyerAuth,
        revision: offer.revision,
        price: "19.50",
      });
      assert.equal((await inbox(supplier)).threads[0].price, 1950);
      const supplierThread = (await inbox(supplier)).threads[0];
      await rfq("offer", {
        ...quote,
        revision: supplierThread.revision,
        price: "19.80",
      });
      const finalThread = (await inbox(buyerAuth)).threads[0];
      await assert.rejects(rfq("accept", { ...quote, session: buyerAuth, revision: 0 }));
      const po = await rfq("accept", { ...quote, session: buyerAuth, revision: finalThread.revision });
      assert.ok(po.poId.startsWith("PO-"));
      assert.equal(po.totalPaise, 1980 * inquiry.quantity);
      assert.equal((await inbox(buyerAuth)).purchaseOrders[0].id, po.poId);
      assert.equal((await inbox(supplier)).purchaseOrders[0].id, po.poId);
      await assert.rejects(rfq("po_status", { session: buyerAuth, poId: po.poId, status: "PROCESSING" }));
      await rfq("po_status", { session: supplier, poId: po.poId, status: "PROCESSING" });
      await rfq("po_status", { session: supplier, poId: po.poId, status: "DISPATCHED" });
      await assert.rejects(rfq("po_status", { session: supplier, poId: po.poId, status: "DELIVERED" }));
      await rfq("po_status", { session: buyerAuth, poId: po.poId, status: "DELIVERED" });
      assert.equal((await inbox(buyerAuth)).purchaseOrders[0].status, "DELIVERED");
      await b2b.onModuleInit();
      let bizCookie = "";
      const bizRes = { setHeader: (_k, v) => { bizCookie = String(v).split(";")[0]; } };
      const bizReq = () => ({ headers: { cookie: bizCookie } });
      const reg = await b2b.accounts(bizReq(), bizRes, {
        action: "register_primary",
        companyName: "Test purchasing",
        gstin: "test-firm",
        name: "Owner",
        email: "owner@acme.test",
        password: "Password123!",
      });
      assert.equal(reg.role, "PRIMARY");
      const secSeat = await b2b.accounts(bizReq(), bizRes, {
        action: "create_seat",
        name: "Buyer One",
        email: "buyer1@acme.test",
        role: "BUYER",
        password: "Password123!",
      });
      assert.equal(secSeat.role, "BUYER");
      await assert.rejects(
        b2b.accounts(bizReq(), bizRes, {
          action: "create_seat",
          name: "Buyer Two",
          email: "buyer2@acme.test",
          role: "BUYER",
          password: "Password123!",
        }),
      );
      const primaryCookie = bizCookie;
      await b2b.accounts(bizReq(), bizRes, {
        action: "login",
        email: "buyer1@acme.test",
        password: "Password123!",
      });
      assert.equal((await b2b.accounts(bizReq(), bizRes, { action: "me" })).role, "BUYER");
      await assert.rejects(
        b2b.accounts(bizReq(), bizRes, {
          action: "toggle_seat",
          seatId: secSeat.seatId,
          isActive: false,
        }),
      );
      const secCookie = bizCookie;
      bizCookie = primaryCookie;
      await b2b.accounts(bizReq(), bizRes, {
        action: "toggle_seat",
        seatId: secSeat.seatId,
        isActive: false,
      });
      bizCookie = secCookie;
      await assert.rejects(b2b.accounts(bizReq(), bizRes, { action: "me" }));
      console.log("Business primary and secondary seat checks passed");
      await db.$executeRaw`UPDATE subscription_term SET leads=1 WHERE id=${firstTerm.id}`;
      assert.equal((await inbox(supplier)).term.remaining, 0);
      const batch = await rfq("create", {
        session: buyerAuth,
        key: random(),
        items: [inquiry, inquiry],
      });
      assert.equal(batch.count, 2);
      const before = (await inbox(buyerAuth)).requests.length;
      await assert.rejects(
        rfq("create", {
          session: buyerAuth,
          key: random(),
          items: [inquiry, { ...inquiry, quantity: -1 }],
        }),
      );
      assert.equal((await inbox(buyerAuth)).requests.length, before);
      const extra = await rfq("create", { ...inquiry, key: random() });
      await assert.rejects(rfq("release", extra));
      await db.$executeRaw`UPDATE subscription_term SET leads=5 WHERE id=${firstTerm.id}`;
      headers.cookie = planSession;
      console.log("RFQ matching, quota and counter-offer checks passed");
      const renew = { ...activate, version: firstTerm.id, revision: 2 };
      await assert.rejects(call("renewPlan", renew));
      await assert.rejects(call("cancelPlan", renew));
      headers.cookie = session;
      await call("savePlan", { ...config, revision: 1, leads: 10 });
      await call("renewPlan", renew);
      await controller.onModuleInit();
      assert.equal((await activeTerm(db, "case")).leads, 5);
      const queued = (await plans()).accounts[0];
      assert(queued.renewal);
      await assert.rejects(
        call("renewPlan", { ...renew, version: queued.version }),
      );
      await call("cancelPlan", { account: "case", version: queued.version });
      assert.equal(await activeTerm(db, "case"), null);
      assert.equal((await inbox(supplier)).threads.length, 0);
      await assert.rejects(rfq("offer", { ...quote, revision: 2 }));
      await call("activatePlan", { ...renew, version: queued.version });
      assert.equal((await activeTerm(db, "case")).leads, 10);
      await db.$executeRaw`UPDATE subscription_term SET starts=now()-interval '32 days',ends=now()-interval '2 days' WHERE account='case' AND cancelled IS NULL`;
      assert.equal(await activeTerm(db, "case"), null);
      assert.equal((await plans()).accounts[0].status, "Expired");
      console.log(
        "Plan configuration, activation, renewal, cancellation and expiry passed",
      );
      headers.cookie = sellerSession;
      const suspendSeller = {
        ...(await getSeller()),
        state: "Suspended",
        reason: "Policy review",
      };
      await call("sellerDecision", suspendSeller);
      await assert.rejects(catalog.image("sku"));
      assert.equal((await adminApi.campaigns())[0].eligible, false);
      assert.equal((await catalog.list()).length, 0);
      await assert.rejects(
        catalog.checkout(
          { items: [{ id: "sku", quantity: 1 }], profile: "vinoth" },
          "http://localhost:3003",
        ),
        (e) => e.getStatus() === 400,
      );
      await call("sellerDecision", {
        ...(await getSeller()),
        state: "Pending",
      });
      await call("sellerDecision", {
        ...(await getSeller()),
        state: "Approved",
        checked: true,
      });
      headers.cookie = session;
      await db.$executeRaw`UPDATE "Product" SET "isApproved"=false WHERE id='sku'`;
      assert.equal((await catalog.list()).length, 0);
      await assert.rejects(catalog.detail("sku"));
      await assert.rejects(catalog.image("sku"));
      await db.$executeRaw`UPDATE "Product" SET "isApproved"=true, channel='B2B' WHERE id='sku'`;
      assert.equal((await catalog.list()).length, 0);
      await db.$executeRaw`UPDATE "Product" SET channel='BOTH' WHERE id='sku'`;
      assert.equal((await catalog.list()).length, 1);
      await db.$executeRaw`UPDATE "Product" SET channel='B2C' WHERE id='sku'`;
      await adminApi.updateKyc(req, "case", {
        status: "PENDING",
        version: (await current()).version,
      });
      assert.equal((await getSeller()).state, "Pending");
      await assert.rejects(
        call("sellerDecision", {
          ...(await getSeller()),
          state: "Approved",
          checked: true,
        }),
      );
      assert.equal((await catalog.list()).length, 0);
      await catalog.onModuleInit();
      const { checkListingContent, inspectImageBuffers, scanImageOcrText, evaluateAutoApproval } = require("./dist/modules/catalog-verification");
      const ocrEmpty = await scanImageOcrText([]);
      assert.equal(ocrEmpty.ocrAvailable, false);
      assert.equal(ocrEmpty.ocrStatus, "MANUAL_REQUIRED");
      const wmProbe = await scanImageOcrText([{ type: "image/jpeg", data: Buffer.from("shutterstock_preview").toString("base64") }]);
      assert.equal(wmProbe.flags[0].code, "WATERMARK_DETECTED");
      const attrMissing = checkListingContent({
        title: "Cotton Shirt",
        description: "Soft breathable cotton shirt.",
        category: "Apparel",
        requiredAttributes: ["brand"],
        specifications: {},
        inclusivePaise: 49900,
        stock: 5,
        imageCount: 1,
      });
      assert.ok(attrMissing.reasons.some((r) => r.code === "MISSING_ATTRIBUTE"));
      assert.equal(evaluateAutoApproval({ reasons: [], ocr: ocrEmpty, sellerApproved: true }).autoApprove, false);
      assert.equal(evaluateAutoApproval({ reasons: [], ocr: { ocrAvailable: true, ocrStatus: "SCANNED", extractedText: "", flags: [] }, sellerApproved: true }).autoApprove, true);
      assert.equal(evaluateAutoApproval({ reasons: [{ field: "title", code: "CONTACT_PHONE", message: "No" }], ocr: { ocrAvailable: true, ocrStatus: "SCANNED", extractedText: "", flags: [] }, sellerApproved: true }).autoApprove, false);
      const tinyPng = Buffer.alloc(24);
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(tinyPng, 0);
      tinyPng.writeUInt32BE(100, 16);
      tinyPng.writeUInt32BE(100, 20);
      assert.equal(inspectImageBuffers([{ type: "image/png", buffer: tinyPng }]).length, 1);
      const validPng = Buffer.from(tinyPng);
      validPng.writeUInt32BE(400, 16);
      validPng.writeUInt32BE(400, 20);
      assert.equal(inspectImageBuffers([{ type: "image/png", buffer: validPng }]).length, 0);
      assert.equal(inspectImageBuffers([{ type: "image/png", buffer: validPng }, { type: "image/png", buffer: validPng }])[0].code, "DUPLICATE_IMAGE");
      const taxCatCheck = checkListingContent({
        title: "Cotton Shirt",
        description: "Soft breathable cotton shirt.",
        category: "Shoes",
        channel: "INVALID",
        gstBasisPoints: 1500,
        activeCategories: ["Electronics"],
        inclusivePaise: 49900,
        stock: 5,
        imageCount: 1,
      });
      assert.equal(taxCatCheck.status, "CHANGES_REQUESTED");
      assert.ok(taxCatCheck.reasons.some((r) => r.code === "INVALID_CHANNEL"));
      assert.ok(taxCatCheck.reasons.some((r) => r.code === "INVALID_GST"));
      assert.ok(taxCatCheck.reasons.some((r) => r.code === "CATEGORY_UNLISTED"));
      const catChannelMismatch = checkListingContent({
        title: "Industrial Valve",
        description: "Steel valve.",
        category: "Industrial Valves",
        channel: "B2C",
        matchedCategoryChannel: "B2B",
        activeCategories: ["Industrial Valves"],
        inclusivePaise: 49900,
        stock: 5,
        imageCount: 1,
      });
      assert.ok(catChannelMismatch.reasons.some((r) => r.code === "CATEGORY_CHANNEL_MISMATCH"));
      const cleanCheck = checkListingContent({
        title: "Cotton Shirt",
        description: "Soft breathable cotton shirt for daily wear.",
        category: "Apparel",
        inclusivePaise: 49900,
        stock: 10,
        imageCount: 2,
      });
      assert.equal(cleanCheck.status, "PENDING_REVIEW");
      assert.equal(cleanCheck.reasons.length, 0);
      const flaggedCheck = checkListingContent({
        title: "Cotton Shirt call 9876543210",
        description: "Email test@example.com or visit https://example.com",
        category: "Apparel",
        inclusivePaise: 49900,
        stock: 10,
        imageCount: 1,
      });
      assert.equal(flaggedCheck.status, "CHANGES_REQUESTED");
      assert.ok(flaggedCheck.reasons.length >= 3);
      await catalog.manageCms(req, { action: "upsert_category", name: "Electronics", slug: "electronics", channel: "BOTH", sortOrder: 1 });
      const b2bCat = await catalog.manageCms(req, { action: "upsert_category", name: "Industrial Valves", slug: "industrial-valves", channel: "B2B", sortOrder: 2 });
      const childCat = await catalog.manageCms(req, { action: "upsert_category", name: "Audio", slug: "audio", parentId: b2bCat.id, channel: "B2C", sortOrder: 3 });
      await catalog.manageCms(req, { action: "toggle_category", id: childCat.id, isActive: false });
      const sec = await catalog.manageCms(req, { action: "upsert_section", slot: "hero-banner", title: "Festive Deals", channel: "B2C", isSponsored: true });
      await db.$executeRaw`CREATE TABLE IF NOT EXISTS "OrderItem"(id text PRIMARY KEY,"orderId" text,"productId" text,qty int)`;
      await db.$executeRaw`CREATE TABLE "PurchaseReview"("itemId" text,stars int,hidden boolean DEFAULT false)`;
      const cmsPublic = await catalog.getCms("B2C");
      assert.equal(cmsPublic.categories.length, 1);
      assert.equal(cmsPublic.categories[0].slug, "electronics");
      assert.equal(cmsPublic.sections.length, 1);
      assert.equal(cmsPublic.sections[0].isSponsored, true);
      assert.ok(Array.isArray(cmsPublic.sponsoredAds));
      await catalog.manageCms(req, { action: "toggle_section", id: sec.id, isActive: false });
      assert.equal((await catalog.getCms("B2C")).sections.length, 0);
      const searchEmpty = await catalog.search("NonExistentItemXYZ", "", "10", "relevance", "false");
      assert.equal(searchEmpty.length, 0);
      const recs = await catalog.recommendations("8");
      assert.ok(Array.isArray(recs));
      const { canTransitionOrder } = require("./dist/modules/order-fulfillment");
      assert.equal(canTransitionOrder("NEW_ORDER", "PACKED"), true);
      assert.equal(canTransitionOrder("NEW_ORDER", "DELIVERED"), false);
      assert.equal(canTransitionOrder("DELIVERED", "RETURN_REQUESTED"), true);
      assert.equal(canTransitionOrder("REFUNDED", "NEW_ORDER"), false);
      await db.$executeRaw`INSERT INTO "User"(id,name,email,role,"isActive") VALUES('cat-u','Cat','catalog-demo@1placee.invalid','SELLER',true)`;
      await db.$executeRaw`INSERT INTO "BusinessAccount"(id,"userId","companyName",city,gstin,pan) VALUES('cat-b','cat-u','Cat Demo','Test','LOCAL-CATALOG-DEMO','LOCAL-DEMO')`;
      await db.$executeRaw`INSERT INTO "Product"(id,"sellerId",title,stock,channel,category,"isApproved","isSuppressed","listingDetails","createdAt") VALUES('inv-sku','cat-b','Inv Item',5,'B2C','Electronics',true,false,'{"inclusivePaise":10000,"gstBasisPoints":1800}',now())`;
      const invOk = await catalog.updateInventory("catalog", { id: "inv-sku", stock: 25 });
      const saveCards = productIds => catalog.manageCms(req, { action: "save_retail_cards", productIds });
      await assert.rejects(saveCards(["inv-sku","inv-sku"]), /different products/);
      await assert.rejects(saveCards(["not-available"]), /available retail/);
      await assert.rejects(saveCards(["a","b","c","d","e"]), /different products/);
      await saveCards(["inv-sku"]);
      assert.deepEqual((await catalog.manageCms(req,{action:"list"})).retailCardIds, ["inv-sku"]);
      const retailCards = await catalog.getCms("B2C");
      assert(retailCards.promoSlots.some(p=>p.productId==="inv-sku"));
      assert(!retailCards.sections.some(s=>s.slot==="retail-card-order"));
      assert(!(await catalog.getCms("B2B")).promoSlots.some(p=>p.productId==="inv-sku"));
      const cardOrder = ["card-d","card-b","card-a","card-c"];
      for (const id of cardOrder) {
        await db.$executeRaw`INSERT INTO "Product"(id,"sellerId",title,stock,channel,category,"isApproved","isSuppressed","listingDetails","createdAt")
          VALUES(${id},'cat-b',${id},2,'B2C','Electronics',true,false,'{"inclusivePaise":10000}',now())`;
      }
      await saveCards(cardOrder);
      assert.deepEqual((await catalog.getCms("B2C")).promoSlots.map(p=>p.productId), cardOrder);
      await db.$executeRaw`UPDATE "Product" SET stock=0 WHERE id='card-b'`;
      await assert.rejects(saveCards(cardOrder), /available retail/);
      assert(!(await catalog.getCms("B2C")).promoSlots.some(p=>p.productId==="card-b"));
      await saveCards([]);
      await db.$executeRaw`DELETE FROM "Product" WHERE id=ANY(${cardOrder}::text[])`;
      const slideIds = [];
      for (let n=1; n<=5; n++) {
        const {id} = await catalog.manageCms(req,{action:"upsert_section",slot:"hero",title:"Test slide "+n,channel:"B2C",sortOrder:n});
        slideIds.push(id);
        for (const variant of ["desktop","mobile"]) {
          await catalog.uploadCmsSectionMedia(req,{sectionId:id,variant,dataUrl:"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="});
        }
      }
      const hero = (await catalog.getCms("B2C")).sections;
      assert.deepEqual(hero.map(s=>s.id),slideIds);
      assert(hero.every(s=>s.config.imageUrl && s.config.mobileImageUrl));
      for (const id of slideIds) await catalog.manageCms(req,{action:"delete_section",id});
      assert.equal((await catalog.getCms("B2C")).sections.length,0);
      console.log("Retail CMS card selection, validation and isolation passed");
      assert.equal(invOk.stock, 25);
      assert.equal(invOk.pricePendingReview, false);
      await assert.rejects(catalog.updateInventory("catalog", { id: "inv-sku", stock: -1 }));
      await assert.rejects(catalog.updateInventory("vinoth", { id: "inv-sku", stock: 10 }));
      const invPrice = await catalog.updateInventory("catalog", { id: "inv-sku", stock: 20, inclusivePaise: 25000 });
      assert.equal(invPrice.pricePendingReview, true);
      console.log("Seller inventory management checks passed");
      await db.$executeRaw`CREATE TYPE "OrderStatus" AS ENUM ('NEW_ORDER','SENT_TO_SELLER','PACKED','SHIPPED','DELIVERED','CANCELLED')`;
      await db.$executeRaw`ALTER TABLE "Order" ALTER COLUMN status TYPE "OrderStatus" USING status::"OrderStatus"`;
      await db.$executeRaw`INSERT INTO "Order"(id,"buyerId",channel,status,"createdAt") VALUES('ord-can','buyer','B2C','NEW_ORDER',now()),('ord-shp','buyer','B2C','SHIPPED',now())`;
      await db.$executeRaw`INSERT INTO "OrderItem"(id,"orderId","productId",qty) VALUES('oi-can','ord-can','inv-sku',3)`;
      const adminOrds = await catalog.adminOrders(req, { action: "list" });
      assert.ok(Array.isArray(adminOrds.b2cOrders));
      assert.ok(Array.isArray(adminOrds.b2bOrders));
      await catalog.adminOrders(req, { action: "cancel", id: "ord-can", reason: "Test cancel" });
      const [restoredProd] = await db.$queryRaw`SELECT stock FROM "Product" WHERE id='inv-sku'`;
      assert.equal(restoredProd.stock, 23);
      await assert.rejects(catalog.adminOrders(req, { action: "cancel", id: "ord-shp" }));
      console.log("Order management and cancellation checks passed");
      const { SandboxPaymentAdapter } = require("./dist/modules/order-fulfillment");
      const sbx = new SandboxPaymentAdapter();
      const p1 = await catalog.createSandboxPaymentIntent({ orderId: "ord-can", amountPaise: 50000, idempotencyKey: "pay-key-1" });
      const p2 = await catalog.createSandboxPaymentIntent({ orderId: "ord-can", amountPaise: 50000, idempotencyKey: "pay-key-1" });
      assert.equal(p1.intentId, p2.intentId);
      assert.equal(p1.status, "PENDING");
      const capPayload = { intentId: p1.intentId, event: "payment.captured" };
      await assert.rejects(catalog.paymentWebhook("0".repeat(64), capPayload));
      await catalog.paymentWebhook(sbx.signForTest(JSON.stringify(capPayload)), capPayload);
      const failPayload = { intentId: p1.intentId, event: "payment.failed" };
      await catalog.paymentWebhook(sbx.signForTest(JSON.stringify(failPayload)), failPayload);
      const ledger = await catalog.adminPayments(req);
      assert.equal(ledger[0].intentId, p1.intentId);
      assert.equal(ledger[0].status, "CAPTURED");
      console.log("Payment gateway sandbox and webhook checks passed");
      const { upsertShipmentForOrder } = require("./dist/modules/order-fulfillment");
      const s1 = await upsertShipmentForOrder(db, "ord-can", "PICKUP_SCHEDULED", "Ready");
      const s2 = await upsertShipmentForOrder(db, "ord-can", "IN_TRANSIT", "Picked up");
      assert.equal(s1.awb, s2.awb);
      assert.equal(s2.status, "IN_TRANSIT");
      assert.equal(s2.events.length, 2);
      const shipments = await catalog.adminLogistics(req, {});
      assert.equal(shipments[0].awb, s1.awb);
      await db.$executeRaw`INSERT INTO "Order"(id,"buyerId",channel,status) VALUES('ord-flow','buyer','B2C','NEW_ORDER')`;
      await db.$executeRaw`INSERT INTO "OrderItem"(id,"orderId","productId",qty) VALUES('oi-flow','ord-flow','inv-sku',1)`;
      await db.$executeRaw`INSERT INTO "CheckoutReceipt"("orderId",receipt) VALUES('ord-flow','{"storefront":"Retail","paymentMode":"DEMO_COD","total":12990000,"gst":1981525,"items":[{"title":"Test phone","quantity":1,"price":12990000}]}')`;
      const advance = (action, profile = "catalog", options = {}) => catalog.fulfillment(req, { action, profile, id: "ord-flow", ...options }, "http://localhost:3000");
      await assert.rejects(advance("pack", "vinoth"));
      const packed = (await advance("pack")).find(row => row.id === "ord-flow");
      assert.equal(packed.status, "PACKED");
      assert.ok(packed.awb);
      await assert.rejects(advance("pack"));
      await assert.rejects(advance("deliver"));
      await assert.rejects(advance("collect", "catalog", {deliveryDate:"2024-02-31"}));
      let deliveryDate = new Date(Date.now()+86400000).toISOString().slice(0,10);
      for (const [action, status] of [["pickup","PACKED"], ["collect","SHIPPED"], ["deliver","DELIVERED"]]) {
        if (action === "deliver") {
          await assert.rejects(advance("schedule", "catalog", {deliveryDate:"2020-01-01"}));
          const revisedDate = new Date(Date.now()+2*86400000).toISOString().slice(0,10);
          for (let i=0;i<2;i++) {
            const updated = await advance("schedule","catalog",{deliveryDate:revisedDate});
            assert.equal(updated.find(row => row.id === "ord-flow").deliveryDate,revisedDate);
          }
          deliveryDate = revisedDate;
          await assert.rejects(advance("deliver"));
          await assert.rejects(advance("deliver", "catalog", {collectedPaise:1}));
        }
        const options = action === "collect" ? {deliveryDate} : action === "deliver" ? {collectedPaise:12990000} : {};
        const row = (await advance(action, "catalog", options)).find(row => row.id === "ord-flow");
        if (action !== "pickup") assert.equal(row.deliveryDate, deliveryDate);
        if (action === "deliver") {
          assert.ok(row.collectedAt);
          assert.equal(row.shipmentEvents.length,3);
          await assert.rejects(advance("deliver", "catalog", options));
        }
        assert.equal(row.status, status);
        assert.equal(row.awb, packed.awb);
      }
      const invoice = (profile, origin) => catalog.fulfillment(req, {action:"invoice",id:"ord-flow",profile}, origin);
      await assert.rejects(invoice("catalog","http://localhost:3003"));
      await assert.rejects(invoice("vinoth","http://localhost:3000"));
      assert.match((await invoice("vinoth","http://localhost:3003")).text,/Sandbox COD collected/);
      const alerts = await db.$queryRaw`SELECT title FROM user_notification WHERE recipient='vinoth-local@1placee.invalid' AND body LIKE '%ord-flow%'`;
      assert.equal(alerts.length, 4);
      await assert.rejects(advance("schedule","catalog",{deliveryDate}));
      const returnOrder = () => catalog.fulfillment(req, { action: "return", profile: "vinoth", id: "ord-flow", reason: "Wrong colour" }, "http://localhost:3003");
      const returned = (await returnOrder()).find(row => row.orderId === "ord-flow");
      assert.equal(returned.afterSales.status, "Requested");
      assert.ok(returned.collectedAt);
      assert.equal(returned.deliveryDate,deliveryDate);
      await assert.rejects(returnOrder());
      console.log("Logistics and shipment tracking checks passed");
      const { decideSettlement, SandboxSettlementAdapter } = require("./dist/modules/order-fulfillment");
      const settleDraft = await catalog.settlements(req, {
        action: "draft",
        kind: "SELLER_SETTLEMENT",
        sellerId: "cat-b",
        orderId: "ord-can",
        grossPaise: 10000,
        feePaise: 500,
        idempotencyKey: "settle-key-1",
      });
      assert.equal(settleDraft.status, "DRAFT");
      assert.equal(settleDraft.netPaise, 9500);
      await assert.rejects(catalog.settlements(req, { action: "approve", id: settleDraft.id }));
      const approvedSettle = await decideSettlement(db, new SandboxSettlementAdapter(), {
        id: settleDraft.id,
        approve: true,
        actorEmail: "checker@1placee.test",
      });
      assert.equal(approvedSettle.status, "QUEUED");
      assert.ok(approvedSettle.externalRef.startsWith("SBX-PAYOUT-"));
      assert.equal((await catalog.settlements(req, { action: "list" }))[0].status, "QUEUED");
      console.log("Returns, refunds and seller settlement checks passed");
      const { ExternalFinanceAdapter } = require("./dist/modules/external-finance");
      const fin = new ExternalFinanceAdapter();
      assert.equal(fin.isConfigured(), false);
      const syncRes = await fin.syncPayout(db, {
        kind: "SETTLEMENT",
        refId: settleDraft.id,
        payload: { settlementId: settleDraft.id },
      });
      assert.equal(syncRes.status, "PENDING_CONFIG");
      const finPayload = { refId: settleDraft.id, event: "payout.paid", externalRef: "FIN-UTR-999" };
      await assert.rejects(catalog.financeWebhook("0".repeat(64), finPayload));
      await catalog.financeWebhook(fin.signForTest(JSON.stringify(finPayload)), finPayload);
      const syncState = await catalog.settlements(req, { action: "sync_logs" });
      assert.equal(syncState.logs[0].status, "PAID");
      assert.equal((await catalog.settlements(req, { action: "list" }))[0].status, "PAID");
      console.log("External Finance API adapter and webhook reconciliation checks passed");
      const { pushNotification, checkRateLimit } = require("./dist/modules/notifications-analytics");
      const n1 = await pushNotification(db, { recipient: "catalog-demo@1placee.invalid", channel: "CATALOG", title: "Approved", body: "Item live" });
      const notes = await catalog.localNotifications("catalog", {});
      assert.equal(notes.length, 1);
      await assert.rejects(catalog.localNotifications("vinoth", { action: "read", id: n1.id }));
      await catalog.localNotifications("catalog", { action: "read", id: n1.id });
      const analytics = await catalog.adminAnalytics(req);
      assert.ok(analytics.products.total >= 1);
      assert.ok(analytics.payments.capturedCount >= 1);
      assert.equal(checkRateLimit("test-rl", 2, 1000), true);
      assert.equal(checkRateLimit("test-rl", 2, 2000), true);
      assert.equal(checkRateLimit("test-rl", 2, 3000), false);
      const { runAsyncVerificationInspection } = require("./dist/modules/catalog-verification");
      await db.$executeRaw`INSERT INTO product_review(id,"productId",revision,status,snapshot,reasons,"submittedBy","reviewedBy") VALUES('rev-manual','inv-sku',1,'APPROVED','{}'::jsonb,'[]'::jsonb,'cat-b','admin@1placee.test') ON CONFLICT("productId") DO UPDATE SET status='APPROVED',"reviewedBy"='admin@1placee.test'`;
      const workerSkip = await runAsyncVerificationInspection(db, "inv-sku", 1);
      assert.equal(workerSkip.skipped, true);
      const [preserved] = await db.$queryRaw`SELECT status,"reviewedBy" FROM product_review WHERE "productId"='inv-sku'`;
      assert.equal(preserved.status, "APPROVED");
      assert.equal(preserved.reviewedBy, "admin@1placee.test");
      const zlib = require("node:zlib");
      const crc32 = (b) => { let c = 0xffffffff; for (const byte of b) { c ^= byte; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0); } return (c ^ 0xffffffff) >>> 0; };
      const chunk = (t, d) => { const td = Buffer.concat([Buffer.from(t), d]); const len = Buffer.alloc(4); len.writeUInt32BE(d.length, 0); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0); return Buffer.concat([len, td, crc]); };
      const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(16, 0); ihdr.writeUInt32BE(16, 4); ihdr[8] = 8; ihdr[9] = 2;
      const rawPx = Buffer.alloc(16 * (1 + 16 * 3), 255); for (let y = 0; y < 16; y++) rawPx[y * (1 + 48)] = 0;
      const realPng = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(rawPx)), chunk("IEND", Buffer.alloc(0))]);
      const realOcr = await scanImageOcrText([{ type: "image/png", data: realPng.toString("base64") }]);
      assert.equal(typeof realOcr.confidence, "number");
      assert.ok(["SCANNED", "LOW_CONFIDENCE"].includes(realOcr.ocrStatus));
      headers.cookie = planSession;
      await assert.rejects(catalog.adminOrders(req, { action: "list" }));
      await assert.rejects(catalog.adminAnalytics(req));
      await assert.rejects(catalog.adminDepartment(req, { department: "ITSecurity" }));
      await assert.rejects(catalog.manageCms(req, { action: "list" }));
      headers.cookie = session;
      const contentEmail = "content.mgr@bnxmail.com";
      await call("save", {
        create: true,
        email: contentEmail,
        name: "Content Lead",
        department: "Content",
        role: "Manager",
        status: "Active",
        password: "ContentPassword123!",
      });
      await db.$executeRaw`UPDATE placee_staff SET temporary=false WHERE email=${contentEmail}`;
      headers.cookie = "";
      await call("login", { email: contentEmail, password: "ContentPassword123!" });
      const contentSession = headers.cookie;
      headers.cookie = contentSession;
      const contentList = await catalog.manageCms(req, { action: "list" });
      assert.ok(Array.isArray(contentList.sections));
      assert.ok(Array.isArray(contentList.auditHistory));
      const contentSec = await catalog.manageCms(req, {
        action: "upsert_section",
        slot: "hero-banner",
        title: "Content Dept Test Banner",
        channel: "B2C",
        startsAt: new Date(Date.now() - 60000).toISOString(),
        endsAt: new Date(Date.now() + 3600000).toISOString(),
        config: { ctaHref: "/search?q=test" },
      });
      assert.equal(contentSec.ok, true);
      const futureSec = await catalog.manageCms(req, {
        action: "upsert_section",
        slot: "hero-banner",
        title: "Future Scheduled Banner",
        channel: "B2C",
        startsAt: new Date(Date.now() + 86400000).toISOString(),
      });
      assert.equal(futureSec.ok, true);
      const publicB2cCms = await catalog.getCms("B2C");
      assert.ok(publicB2cCms.sections.some((s) => s.title === "Content Dept Test Banner"));
      assert.ok(!publicB2cCms.sections.some((s) => s.title === "Future Scheduled Banner"));
      assert.ok(Array.isArray(publicB2cCms.featuredProducts));
      assert.ok(Array.isArray(publicB2cCms.offers));
      assert.ok(Array.isArray(publicB2cCms.brands));
      await assert.rejects(catalog.adminAnalytics(req));
      headers.cookie = session;
      const whData = await catalog.adminDepartment(req, { department: "Warehouse" });
      assert.equal(whData.department, "Warehouse");
      const secData = await catalog.adminDepartment(req, { department: "ITSecurity" });
      assert.equal(secData.controls.rateLimiting, true);
      const trustData = await catalog.adminDepartment(req, { department: "Trust" });
      assert.ok(Array.isArray(trustData.flaggedListings));
      const mktData = await catalog.adminDepartment(req, { department: "Marketing" });
      assert.ok(Array.isArray(mktData.campaigns));
      // Phase 1 security & PostgreSQL cart/wishlist checks
      const { OrdersController } = require("./dist/modules/orders/orders.controller");
      const ordCtrl = new OrdersController(db, { add: async () => ({}) });
      await db.$executeRaw`ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "totalAmount" int NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS "paymentMode" text NOT NULL DEFAULT 'COD'`;
      await db.$executeRaw`ALTER TABLE "OrderItem" ADD COLUMN IF NOT EXISTS "unitPrice" int NOT NULL DEFAULT 0`;
      await db.$executeRaw`ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS slug text NOT NULL DEFAULT ''`;
      await assert.rejects(ordCtrl.listOrders({ headers: {} }));
      await assert.rejects(ordCtrl.createOrder({ headers: {} }, { buyerId: "buyer", totalAmount: 100, paymentMode: "COD" }));
      await assert.rejects(ordCtrl.sendToSeller({ headers: {} }, "ord-can"));
      const authOrds = await ordCtrl.listOrders(req);
      assert.ok(Array.isArray(authOrds));
      await assert.rejects(adminApi.createTicket(req, { name: "X", email: "bad-email", subject: "Hi" }));
      await catalog.localCart("vinoth", { action: "upsert", storefront: "B2C", productId: "sku-1", quantity: 2, snapshot: { title: "Cable" } });
      assert.equal((await catalog.localCart("vinoth", { action: "list", storefront: "B2C" })).length, 1);
      assert.equal((await catalog.localCart("catalog", { action: "list", storefront: "B2C" })).length, 0);
      await catalog.localCart("vinoth", { action: "remove", storefront: "B2C", productId: "sku-1" });
      await catalog.localWishlist("vinoth", { action: "add", storefront: "B2C", productId: "sku-2", snapshot: { title: "Lamp" } });
      assert.equal((await catalog.localWishlist("vinoth", { action: "list", storefront: "B2C" })).length, 1);
      assert.equal((await catalog.localWishlist("catalog", { action: "list", storefront: "B2C" })).length, 0);
      await catalog.localWishlist("vinoth", { action: "clear", storefront: "B2C" });
      console.log("Phase 1 security and PostgreSQL cart/wishlist checks passed");
      // Module 12/13: Shopper HttpOnly cookie auth, guest merge, addresses, profile & order history
      const { handleShopperAuth, initShopperAuthTables, resolveShopperOrLocal, handleShopperProfile, handleShopperAddresses } = require("./dist/modules/shopper-auth");
      await initShopperAuthTables(db);
      await db.$executeRaw`CREATE TYPE "UserRole" AS ENUM ('B2C_BUYER','B2B_BUYER','SELLER','ADMIN_STAFF')`;
      await db.$executeRaw`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS password text NOT NULL DEFAULT ''`;
      await db.$executeRaw`ALTER TABLE "User" DROP COLUMN IF EXISTS role`;
      await db.$executeRaw`ALTER TABLE "User" ADD COLUMN role "UserRole" NOT NULL DEFAULT 'B2C_BUYER'`;
      let shopCookie = "";
      const shopRes = { setHeader: (_k, v) => { shopCookie = String(v).split(";")[0]; } };
      const shopReq = () => ({ headers: { cookie: shopCookie }, ip: "127.0.0.1" });
      const regShop = await handleShopperAuth(db, shopReq(), shopRes, {
        action: "register",
        name: "Shopper One",
        email: "shopper1@test.local",
        password: "ShopperPassword123!",
      }, true);
      assert.equal(regShop.user.role, "B2C_BUYER");
      assert.ok(shopCookie.startsWith("placee_shopper_session="));
      await assert.rejects(handleShopperAuth(db, shopReq(), shopRes, {
        action: "register",
        name: "Dup",
        email: "shopper1@test.local",
        password: "ShopperPassword123!",
      }, true));
      await assert.rejects(handleShopperAuth(db, shopReq(), shopRes, {
        action: "login",
        email: "shopper1@test.local",
        password: "WrongPassword!",
      }, true));
      const shopMe = await handleShopperAuth(db, shopReq(), shopRes, { action: "me" }, true);
      assert.equal(shopMe.user.email, "shopper1@test.local");
      // Cookie MUST override spoofed X-Local-Profile header!
      const spoofed = await resolveShopperOrLocal(db, shopCookie, "vinoth");
      assert.equal(spoofed.email, "shopper1@test.local");
      assert.equal(spoofed.authenticatedByCookie, true);
      // Profile & Address isolation
      const profUpdated = await handleShopperProfile(db, spoofed.email, { action: "update", name: "Shopper Updated", phone: "9876543210", defaultStorefront: "B2B" });
      assert.equal(profUpdated.name, "Shopper Updated");
      assert.equal(profUpdated.defaultStorefront, "B2B");
      const addrs = await handleShopperAddresses(db, spoofed.email, { action: "upsert", label: "Home", recipient: "Shopper One", phone: "9876543210", line1: "12 Main Rd", city: "Chennai", state: "TN", pincode: "600001", isDefault: true });
      assert.equal(addrs.length, 1);
      await assert.rejects(handleShopperAddresses(db, "other@test.local", { action: "remove", id: addrs[0].id }));
      // Passworded account blocks demo_enter bypass
      await assert.rejects(handleShopperAuth(db, shopReq(), shopRes, { action: "demo_enter", email: "shopper1@test.local" }, true));
      // Merge guest cart idempotently
      await catalog.localCart("guest", { action: "merge", storefront: "B2C", items: [{ productId: "m-1", quantity: 2, snapshot: { title: "Merged" } }] }, shopReq());
      await catalog.localCart("guest", { action: "merge", storefront: "B2C", items: [{ productId: "m-1", quantity: 2, snapshot: { title: "Merged" } }] }, shopReq());
      assert.equal((await catalog.localCart("guest", { action: "list", storefront: "B2C" }, shopReq())).length, 1);
      assert.equal((await catalog.localCart("guest", { action: "list", storefront: "B2C" }, shopReq()))[0].quantity, 2);
      // Atomic replace + Retail vs Business boundary + concurrency + expiry + production fallback guard
      await assert.rejects(catalog.localCart("guest", { action: "replace", storefront: "B2C", items: "bad" }, shopReq()));
      assert.equal((await catalog.localCart("guest", { action: "list", storefront: "B2C" }, shopReq())).length, 1);
      await catalog.localCart("guest", { action: "replace", storefront: "B2B", items: [{ productId: "b2b-1", quantity: 5, snapshot: { title: "Bulk" } }] }, shopReq());
      assert.equal((await catalog.localCart("guest", { action: "list", storefront: "B2C" }, shopReq()))[0].productId, "m-1");
      assert.equal((await catalog.localCart("guest", { action: "list", storefront: "B2B" }, shopReq()))[0].productId, "b2b-1");
      await Promise.all([
        catalog.localWishlist("guest", { action: "replace", storefront: "B2C", items: [{ productId: "w-1", snapshot: { title: "W1" } }] }, shopReq()),
        catalog.localWishlist("guest", { action: "replace", storefront: "B2C", items: [{ productId: "w-2", snapshot: { title: "W2" } }] }, shopReq()),
      ]);
      const finalWish = await catalog.localWishlist("guest", { action: "list", storefront: "B2C" }, shopReq());
      assert.equal(finalWish.length, 1);
      // Optimistic concurrency: stale expectedRevision must reject 409 without overwriting DB!
      const vCart = await catalog.localCart("guest", { action: "list", storefront: "B2C", versioned: true }, shopReq());
      assert.equal(typeof vCart.revision, "number");
      await assert.rejects(
        catalog.localCart("guest", { action: "replace", storefront: "B2C", versioned: true, expectedRevision: vCart.revision + 99, items: [] }, shopReq()),
      );
      const vCartAfterConflict = await catalog.localCart("guest", { action: "list", storefront: "B2C", versioned: true }, shopReq());
      assert.equal(vCartAfterConflict.items.length, 1);
      const vCartOk = await catalog.localCart("guest", { action: "replace", storefront: "B2C", versioned: true, expectedRevision: vCart.revision, items: [{ productId: "m-2", quantity: 3, snapshot: { title: "Updated" } }] }, shopReq());
      assert.equal(vCartOk.revision, vCart.revision + 1);
      assert.equal(vCartOk.items[0].productId, "m-2");
      // Expired cookie must reject (no silent fallback to X-Local-Profile)
      await db.$executeRaw`UPDATE shopper_session SET "expiresAt" = now() - interval '1 minute' WHERE "userEmail" = 'shopper1@test.local'`;
      await assert.rejects(resolveShopperOrLocal(db, shopCookie, "vinoth", true));
      // Production mode rejects passwordless fallback and demo_enter
      await assert.rejects(resolveShopperOrLocal(db, undefined, "vinoth", false));
      await assert.rejects(handleShopperAuth(db, { headers: {} }, shopRes, { action: "demo_enter", profile: "vinoth" }, false));
      // Logout destroys server session
      await handleShopperAuth(db, shopReq(), shopRes, { action: "logout" }, true);
      await assert.rejects(handleShopperAuth(db, { headers: { cookie: shopCookie } }, shopRes, { action: "me" }, true));
      // Existing demo account (vinoth-local) can enter via real HttpOnly cookie without resetting User row
      await db.user.upsert({ where: { email: "vinoth-local@1placee.invalid" }, update: {}, create: { name: "Vinothkumar", email: "vinoth-local@1placee.invalid", password: "keep-existing-password", role: "B2C_BUYER" }, select: { id: true } });
      const [beforeUser] = await db.$queryRaw`SELECT password FROM "User" WHERE email='vinoth-local@1placee.invalid'`;
      await handleShopperAuth(db, { headers: {} }, shopRes, { action: "demo_enter", profile: "vinoth" }, true);
      const demoMe = await handleShopperAuth(db, { headers: { cookie: shopCookie } }, shopRes, { action: "me" }, true);
      assert.equal(demoMe.user.email, "vinoth-local@1placee.invalid");
      assert.equal(demoMe.user.hasPassword, false);
      const [keptUser] = await db.$queryRaw`SELECT password FROM "User" WHERE email='vinoth-local@1placee.invalid'`;
      assert.equal(keptUser.password, beforeUser.password);
      console.log("Module 12/13 shopper HttpOnly auth, merge, profile and address checks passed");
      // Phase 2: All 20 departments & 7 roles isolation check
      headers.cookie = session;
      const allDepts = [
        ["Administration", "Administration"], ["HR", "HR"], ["Customers", "Customers"],
        ["Business KYC", "KYC"], ["Seller", "Seller"], ["Catalog", "Catalog"],
        ["Content", "Content"], ["Ads", "Ads"], ["Marketing", "Marketing"],
        ["Orders", "Orders"], ["Logistics", "Pickups"], ["Warehouse", "Warehouse"],
        ["Returns", "Returns"], ["Finance", "Finance"], ["Subscriptions", "Subscriptions"],
        ["B2B", "B2B"], ["Support", "Disputes"], ["Trust", "Trust"],
        ["Analytics", "Analytics"], ["IT Security", "ITSecurity"],
      ];
      for (const [deptName, expectedRoute] of allDepts) {
        const ws = await call("workspace", { page: expectedRoute });
        assert.equal(ws.department, deptName);
      }
      // Verify Executive, Team Leader, Department Head, Division Manager & Delegated Admin boundaries
      const deptSlug = (d) => d.toLowerCase().replace(/[^a-z0-9]/g, "");
      for (const [role, dept, expectTasksOnly] of [
        ["Executive", "Orders", false],
        ["Team Leader", "Warehouse", false],
        ["Department Head", "Marketing", true],
        ["Division Manager", "Trust", true],
        ["Admin", "Analytics", true],
      ]) {
        const em = `r.${deptSlug(role)}.${deptSlug(dept)}@bnxmail.com`;
        let divisionId;
        if (role === "Division Manager") {
          await call("createDivision", { department: dept, name: "OpsDiv" });
          const listed = await call("list");
          divisionId = listed.divisions.find((d) => d.department === dept && d.name === "OpsDiv").id;
        }
        await call("save", {
          create: true,
          email: em,
          name: `${role} Test`,
          department: dept,
          role,
          divisionId,
          delegated: role === "Admin" ? ["Analytics"] : [],
          status: "Active",
          password: "RoleTestPassword123!",
        });
        await db.$executeRaw`UPDATE placee_staff SET temporary=false WHERE email=${em}`;
        headers.cookie = "";
        await call("login", { email: em, password: "RoleTestPassword123!" });
        const sess = await call("session");
        assert.equal(sess.user.role, role);
        assert.equal(sess.user.tasksOnly, expectTasksOnly);
        assert.ok(sess.user.pages.length >= 1);
        await assert.rejects(call("list"));
        await assert.rejects(adminApi.getOverview(req));
        if (dept !== "Orders") await assert.rejects(catalog.adminOrders(req, { action: "list" }));
        if (dept !== "Administration") await assert.rejects(catalog.adminDepartment(req, { department: "Administration" }));
        await assert.rejects(catalog.adminAnalytics(req));
        await assert.rejects(catalog.settlements(req, { action: "list" }));
        await assert.rejects(catalog.manageCms(req, { action: "list" }));
        headers.cookie = session;
      }
      const adminDeptView = await catalog.adminDepartment(req, { department: "Administration" });
      assert.equal(adminDeptView.department, "Administration");
      assert.ok(Array.isArray(adminDeptView.deptSummary) && adminDeptView.deptSummary.length >= 1);
      assert.ok(Array.isArray(adminDeptView.lockedAccounts));
      assert.ok(Array.isArray(adminDeptView.tempApprovals));
      assert.ok(Array.isArray(adminDeptView.recentPolicyEvents));
      console.log("Administration governance overview & RBAC isolation passed");
      console.log("Phase 2 all 20 departments and 7 roles RBAC matrix passed");
      console.log("Notifications, analytics and security checks passed");
      console.log("Product listing verification checks passed");
      console.log("Seller eligibility checks passed");
      console.log("Business KYC masking, access and decision checks passed");
      console.log("Customer directory and order scope checks passed");
      console.log("Payroll draft and approval checks passed");
      console.log("Offboarding checks passed");
      console.log("Temporary approval and expiry checks passed");
      console.log("Task permissions and review checks passed");
      console.log("Division, delegation, approval and restart checks passed");
    }
    console.log("Staff access and reporting checks passed");
  } finally {
    await db.$disconnect();
    await root.$executeRawUnsafe('DROP SCHEMA "' + schema + '" CASCADE');
    await root.$disconnect();
  }
}
test().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
