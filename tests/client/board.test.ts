import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  boardModel,
  iceFromServerTowardRunner,
  orderedServers,
  playsModel,
  type LegalChoice,
  type SeatWire,
} from "../../client/src/board.js";

describe("product board", () => {
  it("draws ice from the server toward the Runner", () => {
    const toward = iceFromServerTowardRunner([{ id: "outer" }, { id: "inner" }]);
    assert.deepEqual(
      toward.map((card) => card.id),
      ["inner", "outer"],
    );
    assert.deepEqual(
      orderedServers([{ id: "remote-1" }, { id: "archives" }, { id: "hq" }, { id: "rd" }]).map((server) => server.id),
      ["hq", "rd", "archives", "remote-1"],
    );
  });

  it("keeps hidden zones as counts (CR 10.2.2a)", () => {
    // These carry fields the board model must never read (deck contents and
    // card definition ids). They are named first, not written inline, so the
    // extra fields typecheck: TypeScript rejects unknown fields only on an
    // object literal written in place.
    const runnerSelf = {
      identityId: "id-r",
      hand: ["grip-1"],
      deckCount: 20,
      deck: [{ title: "Diesel" }],
    };
    // A seat's snapshot names the opponent's identity by card id, as
    // the engine's player view does; only the spectator view adds a title.
    const corpOpponent = {
      identityId: "id-c",
      handCount: 5,
      deckCount: 34,
      deck: [{ title: "Hedge Fund", defId: "hedge-fund" }],
    };
    const facedownIce = { id: "ice-1", defId: "ice-wall" };
    const snapshot: SeatWire = {
      viewer: "runner",
      glossary: {
        "id-r": { title: "The Catalyst", type: "identity" },
        "id-c": { title: "The Syndicate", type: "identity" },
        "grip-1": { title: "Sure Gamble", type: "event", text: "Gain 9." },
      },
      view: {
        self: runnerSelf,
        opponent: corpOpponent,
        servers: [
          {
            id: "hq",
            ice: [facedownIce],
            root: [],
          },
          { id: "rd", ice: [], root: [] },
          { id: "archives", ice: [], root: [] },
        ],
      },
    };
    const board = boardModel(snapshot);
    const hq = board.servers.find((server) => server.id === "hq");
    assert.equal(hq?.ice[0]?.hidden, true);
    assert.equal(hq?.ice[0]?.title, "Ice");
    assert.equal(board.hand.map((card) => card.title).join(","), "Sure Gamble");
    assert.equal(board.corp.deckCount, 34);
    assert.equal(board.corp.handCount, 5);
    assert.equal(board.corp.identity.title, "The Syndicate");
    const rendered = JSON.stringify(board);
    assert.equal(rendered.includes("Hedge Fund"), false);
    assert.equal(rendered.includes("hedge-fund"), false);
    assert.equal(rendered.includes("ice-wall"), false);
    assert.equal(rendered.includes("Diesel"), false);
  });

  it("shows a spectator neither hand", () => {
    const board = boardModel({
      viewer: "spectator",
      view: {
        corp: { handCount: 5, hand: ["secret"] },
        runner: { handCount: 5, hand: ["secret-2"] },
        servers: [],
      },
    });
    assert.equal(board.seesHand, false);
    assert.deepEqual(board.hand, []);
    assert.equal(board.corp.handCount, 5);
    assert.equal(JSON.stringify(board).includes("secret"), false);
  });

  it("takes card images from the snapshot's links", () => {
    const image = "https://card-images.netrunnerdb.com/v2/large/30001.jpg";
    const snapshot: SeatWire = {
      viewer: "spectator",
      glossary: { "id-r": { title: 'René "Loup" Arcemont', type: "identity", code: "30001", image } },
      view: {
        corp: { identity: "Corp" },
        runner: { identityId: "id-r" },
        servers: [],
      } as SeatWire["view"] extends infer V ? V : never,
    };
    assert.equal(boardModel(snapshot).runner.identity.image, image);
  });

  it("groups plays by the host's group and finds the primary one", () => {
    const legal: LegalChoice[] = [
      {
        intent: { type: "basic_gain_credit" },
        label: "Gain 1 credit",
        group: "basic",
        anchor: { kind: "none" },
        default: true,
      },
      {
        intent: { type: "basic_install" },
        label: "Install A in a new remote",
        group: "install",
        anchor: { kind: "card", cardId: "hq-1" },
        target: { kind: "new_remote" },
      },
      {
        intent: { type: "basic_install" },
        label: "Install A protecting HQ",
        group: "install",
        anchor: { kind: "card", cardId: "hq-1" },
        target: { kind: "server", serverId: "hq" },
      },
      {
        intent: { type: "use_paid_ability" },
        label: "Ability",
        group: "ability",
        anchor: { kind: "card", cardId: "corp-id" },
      },
    ];
    const model = playsModel(legal);
    assert.deepEqual(
      model.groups.map((group) => group.group),
      ["ability", "install", "basic"],
    );
    assert.equal(model.primary?.index, 0);
    assert.equal(model.byAnchor.get("card:hq-1")?.length, 2);
    assert.deepEqual(
      model.groups[1]!.plays.map((play) => play.target.kind),
      ["new_remote", "server"],
    );
  });

  it("has no primary play while the other seat decides", () => {
    const model = playsModel([]);
    assert.equal(model.primary, null);
    assert.deepEqual(model.groups, []);
  });

  it("never reads the intent's fields", () => {
    // An intent with throwing getters: building the model must not touch it.
    const intent = new Proxy(
      {},
      {
        get() {
          throw new Error("read an intent field");
        },
        ownKeys() {
          throw new Error("read an intent field");
        },
      },
    );
    const model = playsModel([{ intent, label: "Pass", group: "window", anchor: { kind: "none" }, default: true }]);
    assert.equal(model.primary?.label, "Pass");
  });

  it("files an entry without the new fields as an unanchored choice", () => {
    const model = playsModel([{ intent: {}, label: "Old host" }]);
    assert.equal(model.groups[0]?.group, "choice");
    assert.equal(model.primary, null);
  });

  it("names the run's phase as the rules do, the breach as a step of the Success Phase, and an encounter during it as an encounter (CR 6.9, 6.9.5b, 6.5.9a)", () => {
    const label = (run: { phase: string; breaching?: boolean }) =>
      boardModel({
        viewer: "runner",
        view: {
          self: {},
          opponent: {},
          servers: [{ id: "hq", ice: [], root: [] }],
          run: { attackedServerId: "hq", ...run },
        },
      }).runLabel;
    assert.equal(label({ phase: "approach_ice" }), "Run on HQ · Approach Ice Phase");
    assert.equal(label({ phase: "encounter_ice" }), "Run on HQ · Encounter Ice Phase");
    assert.equal(label({ phase: "movement" }), "Run on HQ · Movement Phase");
    assert.equal(label({ phase: "success" }), "Run on HQ · Success Phase");
    assert.equal(label({ phase: "success", breaching: true }), "Run on HQ · Breach");
    assert.equal(label({ phase: "encounter_ice", breaching: true }), "Run on HQ · Encounter Ice Phase");
    assert.equal(label({ phase: "run_ends" }), "Run on HQ · Run Ends Phase");
  });
});

describe("credits and bids on the board", () => {
  const board = (view: Partial<SeatWire["view"]>) =>
    boardModel({
      viewer: "spectator",
      glossary: {
        "id-r": { title: "The Catalyst", type: "identity" },
        "id-c": { title: "The Syndicate", type: "identity" },
        cyber: { title: "Cyberfeeder", type: "hardware" },
        kati: { title: "Kati Jones", type: "resource" },
        dish: { title: "Primary Transmission Dish", type: "asset" },
        plain: { title: "Cleaver", type: "program" },
      },
      view: {
        corp: { identityId: "id-c" },
        runner: {
          identityId: "id-r",
          installed: ["cyber", "kati", "plain"],
          creditsOnCards: [
            { cardId: "cyber", hostedCredits: null, recurringCredits: 1 },
            { cardId: "kati", hostedCredits: 6, recurringCredits: null },
            { cardId: "id-r", hostedCredits: 2, recurringCredits: null },
          ],
        },
        servers: [{ id: "remote-1", ice: [], root: [{ id: "dish", rezzed: true, recurringCredits: 3 }] }],
        ...view,
      },
    } as unknown as SeatWire);

  it("shows the recurring and the hosted credits on each card, apart (CR 1.9.5a, 1.10.4, 10.2.3a)", () => {
    const model = JSON.stringify(board({}));
    const faces = [...model.matchAll(/\{[^{}]*"title":"[^{}]*\}/g)].map(
      (match) => JSON.parse(match[0]) as Record<string, unknown>,
    );
    const cards = faces.filter((face) => face.title !== "Remote 1" && face.title !== "empty");
    const credits = Object.fromEntries(cards.map((face) => [face.title, [face.hosted, face.recurring]]));
    assert.deepEqual(credits, {
      "The Syndicate": [undefined, undefined],
      "The Catalyst": [2, undefined],
      Cyberfeeder: [undefined, 1],
      "Kati Jones": [6, undefined],
      Cleaver: [undefined, undefined],
      "Primary Transmission Dish": [undefined, 3],
    });
  });

  it("says what each player bid once both bids are revealed (CR 10.14.4)", () => {
    assert.equal(board({}).bids, null);
    assert.equal(board({ revealedBids: null }).bids, null);
    assert.equal(
      board({ revealedBids: { runner: 0, corp: 2, corpGuessed: false } }).bids,
      "Bids revealed: Runner bid 0¢, Corp bid 2¢",
    );
    assert.equal(
      board({ revealedBids: { runner: 1, corp: "even", corpGuessed: true } }).bids,
      "Bids revealed: Runner bid 1¢, Corp guessed even",
    );
  });

  it("says that tags wait to be prevented, and nothing when none do (CR 10.2.3a)", () => {
    assert.equal(board({}).tagsWaiting, null);
    assert.equal(board({ tagsPreventedNextTime: 0 }).tagsWaiting, null);
    assert.equal(
      board({ tagsPreventedNextTime: 1 }).tagsWaiting,
      "The next time the Runner would take tags, 1 is prevented",
    );
    assert.equal(
      board({ tagsPreventedNextTime: 2 }).tagsWaiting,
      "The next time the Runner would take tags, 2 are prevented",
    );
  });
});
