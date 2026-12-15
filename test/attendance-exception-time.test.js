import test from "node:test";
import assert from "node:assert/strict";
import { exceptionRequiresActualTime, explicitCorrectionTime } from "../js/attendance-exception-time.js";

test("只填請假尚待核准的原因時不需要實際時間", () => {
  assert.equal(exceptionRequiresActualTime("leave_pending"), false);
  for (const category of ["", "forgot", "device_failure", "fieldwork", "other"]) {
    assert.equal(exceptionRequiresActualTime(category), true);
  }
});

test("實際補登時間只採明確填報，不由班表或說明推定", () => {
  assert.equal(explicitCorrectionTime({ workEnd: "18:00", workStart: "09:00", reason: "11:30 請假，下午忘記簽退" }), "");
  assert.equal(explicitCorrectionTime({ requestedTime: "17:42", workEnd: "18:00" }), "17:42");
  for (const requestedTime of [undefined, "", " ", "25:00", "18:60", "9:00"]) {
    assert.equal(explicitCorrectionTime({ requestedTime }), "");
  }
});
