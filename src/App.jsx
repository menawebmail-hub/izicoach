import { useState, useEffect, useLayoutEffect, useRef, forwardRef, useImperativeHandle } from "react";
import { supabase } from "./services/supabaseClient.js";
import {
  loadMyStudentPortal,
  mapStudentPortalPayload,
  cancelPendingSync,
  enqueueCoachDataWrite,
  reconcileCoachData,
  clearLocalStateExceptOutbox,
  getSyncStatus,
} from "./data/coachData.js";
import SyncStatusBanner from "./components/SyncStatusBanner.jsx";
import { slotRowBadges } from "./components/slotRowBadges.js";
import { useAuth } from "./auth/useAuth.js";
import { AccountLockout } from "./auth/AccountLockout.jsx";
import { buildCobrosReportXlsx, cobrosReportFileName, cobrosEstadoColor, COBROS_REPORT_COLORS, XLSX_MIME } from "./exports/cobrosReportXlsx.js";
import { classPaymentLimits, isPayableClassQuantity } from "./payments/classPaymentLimits.js";
import { loadChatGroups, saveChatGroups } from "./chat/chatGroupsStorage.js";
import { inviteQrPath } from "./invites/inviteQr.js";
import { changePassword } from "./auth/changePassword.js";
import { ForgotPasswordForm } from "./auth/PasswordRecovery.jsx";
import { handlePhotoFile } from "./photos/resizePhoto.js";
import { resolveRescheduleChain, resolveComboDateStatus, traceRescheduleHistory } from "./schedule/rescheduleChain.js";
import { applyReleaseToClassRow, applyReleaseToCombo, countAttendedSlots, findPendingReleaseCompletions, releaseMessage, releaseStateOf, resolveReleasableDate } from "./schedule/releaseReprogrammedDate.js";
import { applyFusedRepairToClassRow, findFusedGroups, fusedMessage, planFusedRepair, rescheduleDestinationConflict, shortDate } from "./schedule/fusedChains.js";
import { additionMessage, applyAdditionToClassRow, applyAdditionToStudents, findPendingAdditionCompletions, hasCurrentComboForDayAddition, resolveComboDayAddition } from "./schedule/comboDayAddition.js";
import { cleanCombosAfterClassRemoval, comboDatesLeftWithoutCard, editableFromCard, editRefusalMessage, keepDatesWithHistory, regenerateOccurrences, seriesFieldsFromEdit, singleDateEditMessage, singleDateRefusedChanges, studentRemovalBlock, studentRemovalMessage, weekdayChangeMessage } from "./schedule/classEditScope.js";
import { createSlotReader, dueDadaNoticeCount, effectiveComboUsed, getSlotFulfillmentDate, givenByReading, interpretContractDate, isClassDone } from "./schedule/slotStatus.js";
import { comboIndexWithMoveInto, countUsedForCombo, hasSlotMoves } from "./schedule/slotMoves.js";
import { noticeOf, readAttendance, seriesIdOf, slotCardOn, slotClassId } from "./schedule/attendanceRead.js";
import { classCombosAt } from "./schedule/classCombos.js";
import { applyOverrideToClassRow, withoutCardOverride, overrideCardFields, overrideChanges, overrideRefusal, overrideValuesFrom, reprogDestinationValues, seriesEditFromCard } from "./schedule/occurrenceOverrides.js";
import { applyNoticesToClassRow, individualRecoveryMessage, isWholeClassAbsence, noticeMessage, noticeWriteRefusal, pendingNoticeStudentIds } from "./schedule/absenceNotices.js";
import { isDeletedEntry, markAddedDatesDeleted, normalizeDeletedDates } from "./schedule/deletedDates.js";
import { comboDeletionOf, comboDeletionState, comboEndedByDeletion, planClassDeletion } from "./schedule/classDeletion.js";
import { GROUP_SEND_UNAVAILABLE_TEXT, groupMemberCount, groupMemberNames, groupMembersLabel, isGroupChat } from "./chat/groupMembers.js";

// Inject Inter font
if(typeof document!=="undefined"){
  const link=document.createElement("link");
  link.rel="stylesheet";
  link.href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&display=swap";
  document.head.appendChild(link);
  document.body.style.fontFamily="'Inter', system-ui, sans-serif";
}

const C = {
  blue:"#0D1B4B",      // deep navy-indigo for headers
  blue2:"#1A3DB5",     // royal blue primary
  blue3:"#2C5EF7",     // bright royal blue
  blueL:"#EEF2FF",     // very light blue background tint
  white:"#FFFFFF",
  whiteA:"rgba(255,255,255,0.15)",
  whiteB:"rgba(255,255,255,0.25)",
  text:"#0D1B4B",      // deep navy text
  muted:"rgba(255,255,255,0.70)",
  mutedDark:"#6B7BAD", // muted blue-grey
  bg:"#e0e6f5",        // soft blue-white background
  card:"#FFFFFF",
  border:"rgba(13,27,75,0.10)",
  green:"#65CE5A",     // brand green accent
  greenL:"#EDFBEC",    // light green
};

// Shared by the 3 "create package" forms (NewPackageModal, ConfigScreen,
// OnboardingFlow) so their combo-qty validation can't drift out of sync
// again — that exact divergence (one copy defaulting pQty to "" while the
// other two defaulted to "8") was the root cause of a real production bug:
// a combo package silently saved with qty:null.
// OnboardingFlow and PackageForm (now shared by NewPackageModal and
// ConfigScreen) start pQty at "" on purpose (no suggested number): that is
// only safe because every save path still runs isValidComboQty first —
// never remove or bypass this check.
const isValidComboQty=(v)=>{const n=Number(v);return Number.isInteger(n)&&n>0;};

// loadMyStudentPortal / cancelPendingSync / enqueueCoachDataWrite /
// reconcileCoachData live in src/data/coachData.js. The six coach_data keys
// (students/classes/expenses/courts/packages/families) write exclusively via
// enqueueCoachDataWrite (durable outbox + coach_data_compare_and_set RPC) —
// the old debounced direct-upsert syncToSupabase is gone (Fase 2 rollout).
// The student_portal branch reads only through get_my_student_portal
// (loadMyStudentPortal) — never coach_data — and never writes these keys.
const TODAY_DATE=(()=>{const d=new Date();return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0");})();

// --- MENSUAL HELPERS ---
// Canonical "is this the modern mensual shape" check — keyed ONLY on mensualidades[] being an
// array, never on cobroDia's mere presence. A legacy combo (paid+payments[], no mensualidades at
// all) can gain a configurable cobroDia (see EditClassScreen) without ever being silently treated
// as modern elsewhere: every place that used to gate on `packType==="mensual"&&cobroDia` to decide
// "read from mensualidades[]" now uses this instead, so a legacy combo stays on its own paid/
// payments[]-based path — no auto-generated monthly ladder, no mora/pendiente alerts invented for
// a student who was never configured that way, no silent promotion.
const isModernMensual=(combo)=>!!combo&&combo.packType==="mensual"&&Array.isArray(combo.mensualidades);
// Canonical "is this alumno active as a client of the coach" check (deactivation feature).
// Reuses the pre-existing student.status field rather than adding a new one — it already has a
// full Alumnos edit UI (EditS's "Estado" control: "● Activo"/"○ Inactivo") and is set to
// "active" on every newly-created student. Old data that predates this field (status undefined)
// must stay active with no migration, so this only ever excludes the literal "inactive" — never
// requires "active" — unlike the handful of pre-existing ad-hoc `s.status==="active"` checks in
// the Dashboard/Finanzas summary counters, which undercounted exactly that legacy case and are
// now routed through this same helper.
// A separate, older `student.suspended` field exists in this file (read by a couple of Cobros/
// mora filters) but its own toggle UI was deliberately removed from Cobros in favor of Agenda's
// "Pausar" (see git history: "eliminar Suspender de Cobros, solo Pausar en Agenda") — it has no
// reachable way to be set today and is left completely untouched here; "inactivo" is a distinct,
// newer concept with its own field and its own UI.
const isStudentActive=(student)=>!!student&&student.status!=="inactive";
const filterActiveStudents=(students)=>(students||[]).filter(isStudentActive);
// "Vigente" for the inactivation block below: a class SERIES with at least one occurrence, TODAY
// or later, where the student is still a member and that specific occurrence isn't cancelled.
// Built on expandClasses (the SAME per-occurrence resolution — reschedule chains, definitive
// cancellations, pauses — every other date-aware screen in this app already uses) rather than a
// hand-rolled date scan, so "vigente" means exactly what it means everywhere else:
//  - A future occurrence that's merely PAUSED is NOT cancelled (expandClasses only ever sets
//    cancelled=true for cancelType!=="paused") — it still blocks. Pausing is reversible and the
//    student could resume and keep accumulating debt/consuming classes, which is exactly the
//    scenario this whole rule exists to prevent.
//  - A DEFINITIVELY cancelled occurrence (cancelType "cancelled") is excluded — if every future
//    occurrence of a series ends up cancelled this way, nothing vigente remains and the series
//    does not block.
//  - A rescheduled ("cancelled_reprog") occurrence is excluded at its OLD date (cancelled=true
//    there) but expandClasses pushes a second, non-cancelled virtual entry at the resolved target
//    date — if that target is still today-or-later, THAT entry blocks, correctly following the
//    class to its new date instead of losing track of it.
//  - A student removed from class.students matches no occurrence of that series at all, so it
//    can never contribute a block, regardless of how many future dates the series still has.
// Ids are compared as strings, deliberately tolerant of a numeric vs string mismatch on either
// side. Returns each blocking series' title ONCE (Map keyed by _seriesId), never once per date.
const getBlockingClassNamesForStudent=(studentId,rawClasses,todayDate)=>{
  const seen=new Map();
  expandClasses(rawClasses||[]).forEach(c=>{
    if(c.cancelled) return;
    if(c.date<todayDate) return;
    if(!(c.students||[]).some(id=>String(id)===String(studentId))) return;
    if(!seen.has(c._seriesId)) seen.set(c._seriesId,c.title);
  });
  return [...seen.values()];
};
// "YYYY-MM" + n months -> "YYYY-MM".
const mensualAddMonths=(mes,n)=>{
  const [y,m]=String(mes).split("-").map(Number);
  const d=new Date(y,m-1+n,1);
  return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0");
};
// The ONE resolution of what a mensual month costs when it is NOT paid yet: the latest
// combo.preciosMensuales entry with desde <= mes (an explicit coach-defined price, valid from that
// month onward until the next entry — 0 included, never treated as "missing"), else combo.amount,
// the original price. A PAID month never goes through this: its stored mensualidad.monto is history.
const getMontoVigente=(combo,mes)=>{
  let found=null;
  ((combo&&Array.isArray(combo.preciosMensuales))?combo.preciosMensuales:[]).forEach(p=>{
    if(p&&typeof p.desde==="string"&&p.desde<=mes&&typeof p.monto==="number"&&Number.isFinite(p.monto)&&(found===null||p.desde>=found.desde)) found=p;
  });
  if(found) return found.monto;
  const base=combo?combo.amount:undefined;
  return typeof base==="number"&&Number.isFinite(base)?base:(parseInt(base)||0);
};
// Pure: sets the vigente price from `desde` onward — replaces an entry for that exact month, keeps
// every other entry (a later explicit price keeps applying from its own month), sorted by desde.
const applyPrecioMensual=(combo,desde,monto)=>{
  const list=((combo&&Array.isArray(combo.preciosMensuales))?combo.preciosMensuales:[]).filter(p=>p&&p.desde!==desde);
  list.push({desde,monto});
  list.sort((a,b)=>a.desde.localeCompare(b.desde));
  return {...combo,preciosMensuales:list};
};
function getMensualidades(combo) {
  if(!isModernMensual(combo)) return [];
  const existing=combo.mensualidades||[];
  const cobroDia=combo.cobroDia||1;
  const gracia=combo.graciaDias||5;
  const currency=combo.currency||"PYG";
  // Find first month from combo date or first mensualidad
  const startDate=combo.date||TODAY_DATE;
  const startY=parseInt(startDate.split("-")[0]);
  const startM=parseInt(startDate.split("-")[1]);
  // Generate up to current month
  const nowY=parseInt(TODAY_DATE.split("-")[0]);
  const nowM=parseInt(TODAY_DATE.split("-")[1]);
  const result=[];
  let y=startY,m=startM;
  while(y<nowY||(y===nowY&&m<=nowM)){
    const mm=String(m).padStart(2,"0");
    const mesKey=y+"-"+mm;
    const id="M-"+mesKey;
    const maxDay=new Date(y,m,0).getDate();
    const dia=Math.min(cobroDia,maxDay);
    const fechaVenc=y+"-"+mm+"-"+String(dia).padStart(2,"0");
    // Check if existing
    const ex=existing.find(x=>x.mes===mesKey||x.id===id);
    if(ex){
      // Recalculate estado based on current date
      let estado=ex.estado;
      if(ex.fechaPago){estado="pagado";}
      else{
        const vencDate=new Date(fechaVenc+"T12:00:00");
        vencDate.setDate(vencDate.getDate()+gracia);
        const limiteStr=vencDate.getFullYear()+"-"+String(vencDate.getMonth()+1).padStart(2,"0")+"-"+String(vencDate.getDate()).padStart(2,"0");
        estado=TODAY_DATE>limiteStr?"mora":"pendiente";
      }
      // Paid → the stored monto is history. Not paid (e.g. a voided payment's row) → what is due now
      // is the vigente price; the row's own stored amount stays available as montoRegistrado.
      result.push(ex.fechaPago
        ?{...ex,id,mes:mesKey,fechaVencimiento:fechaVenc,estado}
        :{...ex,id,mes:mesKey,fechaVencimiento:fechaVenc,estado,monto:getMontoVigente(combo,mesKey),montoRegistrado:ex.monto});
    } else {
      // Auto-generate
      const vencDate=new Date(fechaVenc+"T12:00:00");
      vencDate.setDate(vencDate.getDate()+gracia);
      const limiteStr=vencDate.getFullYear()+"-"+String(vencDate.getMonth()+1).padStart(2,"0")+"-"+String(vencDate.getDate()).padStart(2,"0");
      const estado=TODAY_DATE>limiteStr?"mora":"pendiente";
      result.push({id,mes:mesKey,estado,fechaVencimiento:fechaVenc,fechaPago:null,monto:getMontoVigente(combo,mesKey),method:null});
    }
    m++;if(m>12){m=1;y++;}
  }
  // Explicitly stored FUTURE months — an advance payment (fechaPago set) or its voided record that
  // still carries the pagoLinkId recovery breadcrumb — are included as-is, so Historial, export and
  // "Anular pago" see them immediately instead of only once that month arrives. Never auto-generated
  // (the loop above still stops at the current month), never written back; one entry per mes.
  const curKey=nowY+"-"+String(nowM).padStart(2,"0");
  const seenFuture=new Set();
  existing.filter(x=>x&&typeof x.mes==="string"&&x.mes>curKey&&(x.fechaPago||x.pagoLinkId))
    .sort((a,b)=>a.mes.localeCompare(b.mes))
    .forEach(ex=>{
      if(seenFuture.has(ex.mes)) return;
      seenFuture.add(ex.mes);
      const [fy,fm]=ex.mes.split("-").map(Number);
      const dia=Math.min(cobroDia,new Date(fy,fm,0).getDate());
      const fechaVenc=ex.mes+"-"+String(dia).padStart(2,"0");
      result.push(ex.fechaPago
        ?{...ex,id:"M-"+ex.mes,mes:ex.mes,fechaVencimiento:fechaVenc,estado:"pagado"}
        :{...ex,id:"M-"+ex.mes,mes:ex.mes,fechaVencimiento:fechaVenc,estado:"pendiente",monto:getMontoVigente(combo,ex.mes),montoRegistrado:ex.monto});
    });
  return result;
}
function getMensualEstado(combo){
  const mens=getMensualidades(combo);
  const mora=mens.filter(m=>m.estado==="mora").length;
  // A not-yet-due future month (only ever present here as a voided advance payment) is never a debt.
  const curMes=TODAY_DATE.slice(0,7);
  const pendiente=mens.filter(m=>m.estado==="pendiente"&&m.mes<=curMes).length;
  const pagado=mens.filter(m=>m.estado==="pagado").length;
  return {mora,pendiente,pagado,total:mens.length,mensualidades:mens};
}
const MESES_LARGO=["Enero","Febrero","Marzo","Abril","Mayo","Junio","Julio","Agosto","Septiembre","Octubre","Noviembre","Diciembre"];
const mesLabel=(mes)=>{
  const [,mm]=(mes||"").split("-");
  const i=parseInt(mm)-1;
  return i>=0&&i<12?MESES_LARGO[i]:(mes||"");
};
// --- END MENSUAL HELPERS ---

// ---- "Anular pago" (mensual) — undo ONE paid mensualidad and its linked income, recoverable after
// a partial write. Pure and read-only; the write itself (App.handleVoidMensualPayment) re-runs the
// guard against the LATEST state right before writing. A payment is identified by (studentId,
// mensualidadId, mes) — content-stable identity within a combo's mensualidades[], never an array
// index that could shift if combos are reordered.
//
// Linking a mensualidad to its income (never guessed from amount alone):
//   1) pagoLinkId — the explicit id PagoModal/createNewClass/updateStudentPacks stamp on BOTH the
//      mensualidad and the expense row at payment time, and that applyVoidMensualidadToCombo below
//      never clears even once the mensualidad is reverted to pendiente. This is what makes partial-
//      write recovery possible at all: the SAME id still finds the SAME expense (findExpenseByPagoLinkId,
//      active or already voided) no matter which of the two writes landed first.
//   2) No pagoLinkId (a historical payment, made before this link existed) — combine category+type+
//      student name+exact amount+exact date (four independent fields, never amount alone;
//      resolveIncomeForMensualidad below). Zero or more than one candidate blocks the action; it is
//      NEVER auto-picked. This path has no stable recovery anchor — once its mensualidad is reverted
//      (fechaPago cleared) there is nothing left to re-match, so it only ever resolves atomically
//      ("ready") or blocks; multi-step recovery is a pagoLinkId-only capability, by nature.
const resolveIncomeForMensualidad=(expenses,student,mensualidad)=>{
  const active=(expenses||[]).filter(e=>e.type==="ingreso"&&!e.voided);
  const candidates=active.filter(e=>e.category==="Cobros clases"&&e.note===student.name&&e.amount===mensualidad.monto&&e.date===mensualidad.fechaPago);
  return candidates.length===1?candidates[0]:null;
};
// The ONE expense sharing this pagoLinkId — active OR already voided; resolveMensualVoidState below
// decides what "already voided" means (needs-student-update vs already-complete). Unlike
// resolveIncomeForMensualidad's fallback, never excludes voided rows — that exclusion is exactly
// what used to strand a partial write in a permanent "income-unresolved" dead end. Zero or 2+
// matches is never resolved — treated like "can't find the income", never guessed.
const findExpenseByPagoLinkId=(expenses,pagoLinkId)=>{
  if(!pagoLinkId) return null;
  const matches=(expenses||[]).filter(e=>e.pagoLinkId===pagoLinkId);
  return matches.length===1?matches[0]:null;
};
// The one combo, among this student's own combos, that actually holds this exact mensualidad — content
// identity (id+mes), never an array index. Zero or more than one match (should not happen in practice,
// but data can be inconsistent) is treated as unresolved, never guessed. Matches regardless of the
// mensualidad's current estado, so it still finds it mid-recovery (already reverted to pendiente).
const findMensualComboWithMensualidad=(student,mensualidadId,mes)=>{
  const matches=(student&&student.combos||[]).filter(c=>c.packType==="mensual"&&(c.mensualidades||[]).some(m=>m.id===mensualidadId&&m.mes===mes));
  return matches.length===1?matches[0]:null;
};
// Every state "Anular pago" (or its recovery) can be in for ONE mensualidad, computed fresh against
// the LATEST students/expenses — never cached, never inferred from what a confirm screen captured
// earlier (guardVoidMensualPayment re-runs this at write time). States:
//   ready                 — mensualidad pagado, income active: the normal case, both writes needed.
//   needs-student-update  — income already voided (found via pagoLinkId, INCLUDING voided rows),
//                           mensualidad still reads pagado: only the students write remains.
//   needs-expense-update  — mensualidad already pendiente (pagoLinkId survives the revert on
//                           purpose — see applyVoidMensualidadToCombo), income still active: only
//                           the expenses write remains.
//   already-complete       — mensualidad pendiente AND income voided: nothing left to do. A real,
//                           distinct outcome — never reported as an error, never re-written.
//   blocked                 — invalid input, no combo/mensualidad found, or a pagoLinkId (present or
//                           absent) that can't be resolved to exactly one expense when one is needed.
const resolveMensualVoidState=({student,mensualidadId,mes,expenses})=>{
  const blocked=(reason)=>({state:"blocked",reason});
  if(!student||!mensualidadId||!mes) return blocked("invalid");
  const combo=findMensualComboWithMensualidad(student,mensualidadId,mes);
  if(!combo) return blocked("combo-unresolved");
  const mensualidad=getMensualEstado(combo).mensualidades.find(m=>m.id===mensualidadId&&m.mes===mes);
  if(!mensualidad) return blocked("combo-unresolved");
  const isPaid=mensualidad.estado==="pagado";
  const pagoLinkId=mensualidad.pagoLinkId||null;
  const base={studentId:student.id,studentName:student.name,mensualidadId,mes,pagoLinkId,
    amount:mensualidad.montoRegistrado!==undefined?mensualidad.montoRegistrado:mensualidad.monto,method:mensualidad.method||"efectivo"};
  if(!pagoLinkId){
    if(!isPaid) return blocked("not-paid");
    const expense=resolveIncomeForMensualidad(expenses,student,mensualidad);
    if(!expense) return blocked("income-unresolved");
    return {...base,state:"ready",expenseId:expense.id,fechaPago:mensualidad.fechaPago};
  }
  const linked=findExpenseByPagoLinkId(expenses,pagoLinkId);
  if(isPaid){
    if(!linked) return blocked("income-unresolved");
    return linked.voided
      ?{...base,state:"needs-student-update",expenseId:linked.id,fechaPago:mensualidad.fechaPago}
      :{...base,state:"ready",expenseId:linked.id,fechaPago:mensualidad.fechaPago};
  }
  if(!linked) return blocked("income-unresolved");
  return linked.voided
    ?{...base,state:"already-complete",expenseId:linked.id}
    :{...base,state:"needs-expense-update",expenseId:linked.id};
};
// Write-time guard: re-runs the resolver against the LATEST students/expenses and refuses
// ({state:"blocked",reason}) unless the exact link the user confirmed (expectedPagoLinkId) is still
// the one resolved — a concurrent change (a new payment overwriting the mensualidad's pagoLinkId,
// another tab already handling it, ...) never gets silently re-targeted at a different row. Returns
// the FULL resolved state on success (never a bare "safe to write" flag) so the caller knows exactly
// which write(s), if any, are still needed — including "already-complete", which needs none.
const guardVoidMensualPayment=({student,mensualidadId,mes,expenses,expectedPagoLinkId})=>{
  const r=resolveMensualVoidState({student,mensualidadId,mes,expenses});
  if(r.state==="blocked") return r;
  if(expectedPagoLinkId!==undefined&&r.pagoLinkId!==expectedPagoLinkId) return {state:"blocked",reason:"changed"};
  return r;
};
// Pure row update: only this ONE mensualidad goes back to pendiente. Clearing fechaPago (not just
// estado) matters — getMensualidades' own recompute (line ~86 above) forces estado back to "pagado"
// whenever fechaPago is set, regardless of the stored estado, so leaving it would silently undo this.
// pagoLinkId is deliberately NEVER cleared here — it's the minimal recovery breadcrumb: if the
// matching expense write hasn't landed yet (needs-expense-update), this is what lets a later attempt
// still find and void the SAME expense, without it this pendiente row would be indistinguishable
// from an ordinary never-paid month and the income would be orphaned forever.
// historialPagos (payment/void event log of ONE month) is updated in the same write: exactly the event
// whose pagoLinkId is the payment being voided is marked anulado with anuladoEl. A row that has no log
// yet (paid before historialPagos existed) gets its current payment materialized as that ONE anulado
// event, so its history never depends on being rebuilt from Finanzas afterwards.
const mensualEventFromRow=(row,estado,extra={})=>({pagoLinkId:row.pagoLinkId===undefined?null:row.pagoLinkId,monto:row.monto,fechaPago:row.fechaPago||null,method:row.method||null,estado,...extra});
const applyVoidMensualidadToCombo=(combo,mensualidadId,mes,anuladoEl)=>{
  const mens=(combo.mensualidades||[]).map(m=>{
    if(!(m.id===mensualidadId&&m.mes===mes)) return m;
    const link=m.pagoLinkId===undefined?null:m.pagoLinkId;
    const log=Array.isArray(m.historialPagos)?m.historialPagos:[];
    const hasEvent=log.some(e=>e&&(e.pagoLinkId===undefined?null:e.pagoLinkId)===link&&e.estado==="pagado");
    const historialPagos=hasEvent
      ?log.map(e=>(e&&(e.pagoLinkId===undefined?null:e.pagoLinkId)===link&&e.estado==="pagado")?{...e,estado:"anulado",anuladoEl:anuladoEl||null}:e)
      :[...log,mensualEventFromRow(m,"anulado",{anuladoEl:anuladoEl||null})];
    return {...m,estado:"pendiente",fechaPago:null,historialPagos};
  });
  return {...combo,mensualidades:mens};
};
// Pure row update: the expense is never deleted (Finanzas must keep it visible in the movement
// history) — only flagged voided, which every income-total computation must exclude.
const applyVoidExpense=(expense,todayDate)=>({...expense,voided:true,voidedAt:todayDate});
// The ONE rule every financial aggregate uses (Dashboard's Balance del mes, Finanzas' monthly/annual
// totals): a voided movement stays in the history, badged "Anulado", but never adds or subtracts.
const countsInFinancialTotals=(e)=>!!e&&e.voided!==true;
const VOID_MENSUAL_MESSAGES={
  "invalid":"No se pudo identificar este pago.",
  "combo-unresolved":"No se pudo identificar de forma inequívoca el combo mensual de este pago.",
  "not-paid":"Esta mensualidad ya no figura como pagada.",
  "income-unresolved":"No se pudo identificar de forma inequívoca el ingreso correspondiente a este pago.",
  "changed":"El pago cambió desde que se abrió esta pantalla. Cerrá y volvé a intentarlo.",
  "write-pending":"Hay cambios pendientes de sincronizar. Esperá unos segundos e intentá de nuevo.",
  "void-window-closed":"Este pago ya está cerrado. Solo puede consultarse en el Historial de Pagos.",
  // A payment recorded before mensualidades[] existed at all (combo.paid+combo.payments[], no
  // per-month row to identify or revert) — genuinely out of scope for this action, never silently
  // hidden. Real legacy shape found in production: packType "mensual", paid:true, one payments[]
  // entry, mensualidades entirely absent (not just empty), and no matching income row at all.
  // Message deliberately avoids internal field/reason names — a coach reading this never needs to
  // know what "mensualidades[]" or "pagoLinkId" mean.
  "legacy-unsupported":"Este pago pertenece a un registro anterior y no tiene un ingreso financiero asociado. No puede anularse automáticamente.",
};
const voidMensualMessage=(reason)=>VOID_MENSUAL_MESSAGES[reason]||"Esta acción no está disponible en este momento.";
// Decides whether "Anular pago"/"Completar anulación" appears for ONE Historial-de-Pagos row
// (`payment`, as built by PaymentCard's allPayments — a combo/individual `payments[]` entry OR a
// mensual `mensualidades[]` entry, both carrying `packType`) and, if it does, whether it's enabled
// and which action it performs. Gated by `packType` ALONE — never by `comboTotal===null` (also true
// for a mensual combo's LEGACY payments[] entries, since total is null for every mensual combo) and
// never by presence of `mes` (a pre-mensualidades[] payment never has one) — a mensual payment is
// NEVER silently hidden just for being legacy or missing `mes`; it shows, disabled with the exact
// reason, whenever it can't be resolved. "already-complete" is the one state deliberately reported
// as invisible here — PaymentCard's own allPayments filter already keeps such a row out of the list
// entirely (nothing left to show or do), so this only has to say so for direct callers/tests.
// Read-only; never mutates its inputs.
const resolveVoidButtonState=(payment,student,expenses)=>{
  if(!payment||payment.packType!=="mensual") return {visible:false,enabled:false,action:null,reason:null,pagoLinkId:null,expenseId:null};
  if(!payment.mes) return {visible:true,enabled:false,action:"void",reason:"legacy-unsupported",pagoLinkId:null,expenseId:null};
  const r=resolveMensualVoidState({student,mensualidadId:payment.id,mes:payment.mes,expenses});
  if(r.state==="blocked") return {visible:true,enabled:false,action:"void",reason:r.reason,pagoLinkId:payment.pagoLinkId||null,expenseId:null};
  if(r.state==="already-complete") return {visible:false,enabled:false,action:null,reason:null,pagoLinkId:null,expenseId:null};
  return {visible:true,enabled:true,reason:null,action:r.state==="ready"?"void":"complete",state:r.state,pagoLinkId:r.pagoLinkId,expenseId:r.expenseId};
};

// ---- Mensual payment (Cobros → PagoModal) — the write-side twin of "Anular pago" above. Pure and
// read-only; App.handleRecordMensualPayment re-runs guardMensualPayment against the LATEST students/
// expenses right before writing, exactly like guardVoidMensualPayment.
//
// Stable identity of the ONE mensual obligation the card shows, captured when PagoModal opens. id
// alone can collide (combo ids are combos.length+1, reused after a deletion), so sourceClassId and
// date join it; amount/cobroDia are compared too, so a concurrent edit of that combo is refused
// instead of silently paying against a combo that changed after the modal opened.
const mensualComboIdentity=(combo)=>combo?{id:combo.id,sourceClassId:combo.sourceClassId===undefined?null:combo.sourceClassId,date:combo.date||null,amount:combo.amount,cobroDia:combo.cobroDia}:null;
// String-tolerant (number vs string ids), and null/undefined read as the same "absent".
const sameIdPart=(a,b)=>(a===undefined||a===null)?(b===undefined||b===null):(b!==undefined&&b!==null&&String(a)===String(b));
const resolveMensualPaymentTarget=(student,target)=>{
  const blocked=(reason)=>({state:"blocked",reason});
  if(!student||!target) return blocked("invalid");
  const matches=[];
  (student.combos||[]).forEach((c,i)=>{
    if(isModernMensual(c)&&sameIdPart(c.id,target.id)&&sameIdPart(c.sourceClassId,target.sourceClassId)&&(c.date||null)===target.date) matches.push(i);
  });
  if(matches.length!==1) return blocked("combo-unresolved");
  const combo=student.combos[matches[0]];
  if(combo.amount!==target.amount||combo.cobroDia!==target.cobroDia) return blocked("changed");
  return {state:"ok",comboIndex:matches[0],combo};
};
const isValidMesKey=(mes)=>{
  if(typeof mes!=="string"||mes.length!==7||mes[4]!=="-") return false;
  return isValidIsoDate(mes+"-01");
};
// Whether ONE period of the target obligation may be paid now. Reuses resolveMensualVoidState (scoped
// to the target combo only — the obligation is already explicitly resolved, never re-guessed) so
// payment and "Anular pago" read the same states:
//   no stored row / pendiente without link / void already-complete → ok (a new pagoLinkId is minted)
//   pagado (income active or unresolvable)                          → already-paid
//   pagado + income voided, or pendiente + income active            → void-incomplete
//   anything ambiguous or inconsistent                              → blocked, zero writes
// Mensual payments are confirmed in chronological order: the first month since the combo started that
// is not paid yet (₲0 paid counts as paid; a voided month is pending again), strictly before `mes`, or
// null. Months not stored yet (not generated/paid) are pending too.
const firstUnpaidMonthBefore=(combo,mes)=>{
  const paid=new Set(getMensualidades(combo).filter(m=>m.estado==="pagado").map(m=>m.mes));
  const start=(combo.date||"").slice(0,7);
  if(!start||start>=mes) return null;
  for(let m=start;m<mes;m=mensualAddMonths(m,1)){ if(!paid.has(m)) return m; }
  return null;
};
const guardMensualPayment=({student,target,mes,fechaPago,monto,expenses})=>{
  const blocked=(reason)=>({state:"blocked",reason});
  if(!isValidMesKey(mes)||!isValidIsoDate(fechaPago)||!Number.isInteger(monto)||monto<0) return blocked("invalid");
  const t=resolveMensualPaymentTarget(student,target);
  if(t.state==="blocked") return t;
  const {combo,comboIndex}=t;
  if(mes<(combo.date||"").slice(0,7)) return blocked("before-start");
  const skipped=firstUnpaidMonthBefore(combo,mes);
  const ok=skipped?{state:"blocked",reason:"skip-month",mes:skipped}:{state:"ok",comboIndex,combo};
  const stored=(combo.mensualidades||[]).filter(m=>m&&m.mes===mes);
  if(stored.length>1) return blocked("ambiguous");
  if(stored.length===0) return ok;
  const canonical=getMensualidades(combo).find(m=>m.mes===mes);
  if(!canonical) return (!stored[0].fechaPago&&!stored[0].pagoLinkId)?ok:blocked("ambiguous");
  const v=resolveMensualVoidState({student:{...student,combos:[combo]},mensualidadId:"M-"+mes,mes,expenses});
  if(canonical.estado==="pagado"){
    if(v.state==="needs-student-update") return blocked("void-incomplete");
    if(v.state==="ready"||(v.state==="blocked"&&v.reason==="income-unresolved")) return blocked("already-paid");
    return blocked("ambiguous");
  }
  if(v.state==="already-complete") return ok;
  if(v.state==="needs-expense-update") return blocked("void-incomplete");
  if(v.state==="blocked"&&v.reason==="not-paid") return ok;
  return blocked("ambiguous");
};
// Pure row update: marks exactly ONE period of this combo paid — updates its stored row in place (by
// mes) or materializes it. Never touches amount/cobroDia/date or any other period.
// Every payment also appends ONE "pagado" event to the month's historialPagos — never reusing or
// overwriting an earlier event. A voided row from before historialPagos existed keeps its voided
// payment as an anulado event first (its data would otherwise be overwritten by this payment).
const applyMensualPaymentToCombo=(combo,{mes,fechaPago,monto,method,pagoLinkId})=>{
  const mens=[...(combo.mensualidades||[])];
  const idx=mens.findIndex(m=>m&&m.mes===mes);
  const event={pagoLinkId,monto,fechaPago,method,estado:"pagado"};
  if(idx>=0){
    const prev=mens[idx];
    const log=Array.isArray(prev.historialPagos)?prev.historialPagos:(prev.pagoLinkId?[mensualEventFromRow(prev,"anulado",{fechaPago:null,anuladoEl:null})]:[]);
    mens[idx]={...prev,estado:"pagado",fechaPago,monto,method,pagoLinkId,historialPagos:[...log,event]};
  } else {
    const [py,pm]=mes.split("-").map(Number);
    const dia=Math.min(combo.cobroDia||1,new Date(py,pm,0).getDate());
    mens.push({id:"M-"+mes,mes,estado:"pagado",fechaVencimiento:mes+"-"+String(dia).padStart(2,"0"),fechaPago,monto,method,pagoLinkId,historialPagos:[event]});
  }
  return {...combo,mensualidades:mens};
};
// "2026-10" -> "Octubre 2026" — the year is always kept (an advance payment can cross a year boundary).
const mensualPeriodLabel=(mes)=>mesLabel(mes)+" "+String(mes||"").slice(0,4);
// "Guardar monto para [Mes]": sets the vigente price from `mes` onward WITHOUT paying — only
// for the current or a future month (a past month's amount is recorded by paying it) and never for a
// month already paid. Same target resolution as a payment.
const guardMensualAmountSave=({student,target,mes,monto})=>{
  const blocked=(reason)=>({state:"blocked",reason});
  if(!isValidMesKey(mes)||!Number.isInteger(monto)||monto<0) return blocked("invalid");
  const t=resolveMensualPaymentTarget(student,target);
  if(t.state==="blocked") return t;
  const {combo,comboIndex}=t;
  if(mes<TODAY_DATE.slice(0,7)) return blocked("amount-past-month");
  if(mes<(combo.date||"").slice(0,7)) return blocked("before-start");
  const canonical=getMensualidades(combo).find(m=>m.mes===mes);
  if(canonical&&canonical.estado==="pagado") return blocked("already-paid");
  if(getMontoVigente(combo,mes)===monto) return blocked("amount-unchanged");
  return {state:"ok",comboIndex,combo};
};
// A paid mensualidad can still be voided from Detalles de Pagos while its month is the current or a
// future one, OR while it was paid during the current month (a late payment stays correctable until
// that month ends). After that it is closed history — read-only in Historial de Pagos.
const isMensualVoidWindowOpen=(row)=>{
  const cur=TODAY_DATE.slice(0,7);
  return !!row&&(String(row.mes||"")>=cur||String(row.fechaPago||"").slice(0,7)===cur);
};
// What Detalles de Pagos shows for ONE month of the paid obligation: pendiente (what is due now),
// pagado (historical data + whether "Anular Pago" is still allowed) or incompleta (a half-done void,
// operable at any age). Void state comes from resolveVoidButtonState — the same resolver the void
// handler re-runs — never a second rule.
const resolveDetallesMonth=(combo,mes,student,expenses)=>{
  const row=getMensualidades(combo).find(m=>m.mes===mes)||null;
  if(!row) return {mes,kind:"pendiente",monto:getMontoVigente(combo,mes),row:null};
  const btn=(row.fechaPago||row.pagoLinkId)?resolveVoidButtonState({packType:"mensual",id:row.id,mes,pagoLinkId:row.pagoLinkId},student,expenses):null;
  if(btn&&btn.visible&&btn.action==="complete") return {mes,kind:"incompleta",row,btn};
  if(row.estado==="pagado") return {mes,kind:"pagado",row,btn,voidWindowOpen:isMensualVoidWindowOpen(row)};
  return {mes,kind:"pendiente",monto:row.monto,row};
};
// Historial de Pagos events of ONE month (read-only): the row's historialPagos, or — for a row saved
// before historialPagos existed — one event read from the row itself (paid → pagado; voided with its
// link → anulado). Never written back. Dates missing from an event (legacy) are read from its linked
// income (date / voidedAt); an event whose state disagrees with its income is a half-done void
// ("incompleta"). isActive = the month's current, operative payment (the only one with a receipt).
const buildMensualHistoryEvents=(row,expenses)=>{
  if(!row) return [];
  const log=Array.isArray(row.historialPagos)?row.historialPagos
    :row.fechaPago?[mensualEventFromRow(row,"pagado")]
    :row.pagoLinkId?[mensualEventFromRow(row,"anulado",{anuladoEl:null})]
    :[];
  const rowLink=row.pagoLinkId===undefined?null:row.pagoLinkId;
  return log.filter(Boolean).map(e=>{
    const link=e.pagoLinkId===undefined?null:e.pagoLinkId;
    const inc=link?(expenses||[]).find(x=>x&&x.pagoLinkId===link)||null:null;
    const incompleta=!!inc&&((e.estado==="anulado"&&!inc.voided)||(e.estado==="pagado"&&inc.voided));
    return {...e,pagoLinkId:link,
      fechaPago:e.fechaPago||(inc&&inc.date)||null,
      anuladoEl:e.anuladoEl||(e.estado==="anulado"&&inc&&inc.voidedAt)||null,
      estado:incompleta?"incompleta":e.estado,
      isActive:!incompleta&&e.estado==="pagado"&&!!row.fechaPago&&link===rowLink};
  });
};
// ESTADO MENSUAL of ONE modern mensual combo — the single reading shared by the Cobros card and the Student
// Portal (pure; only the canonical helpers above: getMensualEstado, getMontoVigente, mensualAddMonths).
// Próxima mensualidad = always the month right after the current one; its amount is the vigente one
// (getMontoVigente), or the stored amount if it was already paid in advance. showNext is false when the
// combo only starts after that month. currentRow is the current month's row (null before the combo starts).
const buildMensualSummary=(combo)=>{
  const est=getMensualEstado(combo);
  const oldestMora=est.mensualidades.find(m=>m.estado==="mora");
  let diasV=0;
  if(oldestMora){
    const venc=new Date(oldestMora.fechaVencimiento+"T12:00:00");
    const hoy=new Date(TODAY_DATE+"T12:00:00");
    diasV=Math.floor((hoy-venc)/(1000*60*60*24));
  }
  const isMora=est.mora>0;
  const isPendiente=est.pendiente>0&&!isMora;
  const isAlDia=!isMora&&!isPendiente;
  const moraMonths=est.mensualidades.filter(m=>m.estado==="mora").map(m=>{const [,mm]=m.mes.split("-");return MESES_LARGO[parseInt(mm)-1];});
  const curMes=TODAY_DATE.slice(0,7);
  const currentRow=est.mensualidades.find(m=>m.mes===curMes)||null;
  const nextMes=mensualAddMonths(curMes,1);
  const showNext=!(nextMes<(combo.date||"").slice(0,7));
  const nextRow=est.mensualidades.find(m=>m.mes===nextMes);
  const nextPaid=!!(nextRow&&nextRow.estado==="pagado");
  const nextMonto=nextPaid?nextRow.monto:getMontoVigente(combo,nextMes);
  return {est,isMora,isPendiente,isAlDia,diasV,moraMonths,cobroDia:combo.cobroDia,graciaDias:combo.graciaDias||5,curMes,currentRow,nextMes,showNext,nextPaid,nextMonto};
};
// ESTADO MENSUAL of a LEGACY mensual entry (no mensualidades[]) — the original paid/payDate reading, shared by
// the Cobros card and the Student Portal. Pure.
const buildMensualLegacySummary=(legacyMensual)=>{
  const lastDate=legacyMensual?.payDate||legacyMensual?.date||TODAY_DATE;
  const lastPay=new Date(lastDate+"T12:00:00");
  const today=new Date(TODAY_DATE+"T12:00:00");
  const isPaid=legacyMensual?.paid===true;
  const nextDue=isPaid?new Date(lastPay.getFullYear(),lastPay.getMonth()+1,lastPay.getDate()):lastPay;
  const diffDays=Math.floor((today-nextDue)/(1000*60*60*24))+1;
  const overdue=!isPaid||diffDays>0;
  return {isPaid,diffDays,overdue};
};
// Historial de Pagos of ONE student — the single list shared by the Cobros "Historial de Pagos" sheet and the
// Student Portal: every combo/individual/legacy payment (payments[]) plus one entry per payment EVENT of each
// mensual month (buildMensualHistoryEvents: a voided payment stays listed as anulado next to the later one that
// replaced it). Each entry's key is the record's own identity (its combo's identity + the payment's own fields /
// the mensualidad's mes), never a position in any array. Read-only, never written back.
const buildStudentPaymentHistory=(s,expenses)=>(s.combos||[]).flatMap((c,comboIndex)=>{
  const comboKey=[c.packType,c.id,c.sourceClassId,c.date].map(v=>v===undefined||v===null?"":String(v)).join("|");
  const reg=(c.payments||[]).map(p=>({...p,comboTotal:c.total,packType:c.packType,comboIndex,key:"p|"+comboKey+"|"+[p.id,p.date,p.amount,p.qty,p.method].map(v=>v===undefined||v===null?"":String(v)).join("|")}));
  const mens=(c.mensualidades||[]).flatMap(m=>{
    const events=buildMensualHistoryEvents(m,expenses);
    return events.map(ev=>({key:"m|"+comboKey+"|"+m.mes+"|"+(ev.pagoLinkId===null?"sin-vinculo:"+ev.estado:ev.pagoLinkId),
      id:m.id,qty:1,amount:ev.monto,method:ev.method||"",date:ev.fechaPago,comboTotal:null,
      detail:"Mensualidad "+mensualPeriodLabel(m.mes),mes:m.mes,pagoLinkId:ev.pagoLinkId,packType:c.packType,
      eventEstado:ev.estado,anuladoEl:ev.anuladoEl,isActive:ev.isActive,monthEvents:events}));
  });
  return [...reg,...mens];
});
// Historial de Pagos / Compartir: the dates a payment's classes actually take place on, read with the same slot reader
// Detalles de Pagos uses — a reprogrammed class (also through a chain X→Y→Z, or a recovery) shows its final date; any
// other class keeps its contractual date. payment.dates (the stored identity of the paid slots) is never changed.
// Also for an archived combo, or one whose class no longer lists the student (its class is found by sourceClassId).
// paymentDateChains: one chain per stored date — [stored] or, for a reprogramming with a destination, its whole path
// [original, …intermediate, final] (the same reschedulePath Detalles de Pagos draws). effectivePaymentDates = each final.
const paymentDateChains=(student,payment,cards)=>{
  const dates=(payment&&payment.dates)||[];
  const combo=payment&&payment.comboIndex!==undefined?((student&&student.combos)||[])[payment.comboIndex]:null;
  if(!combo||dates.length===0||combo.packType==="mensual") return dates.map(d=>[d]);
  const sid=student.id;
  const mine=(cards||[]).filter(c=>(c.students||[]).includes(sid)||(combo.sourceClassId!==undefined&&String(c._seriesId!==undefined?c._seriesId:c.id)===String(combo.sourceClassId)));
  if(mine.length===0) return dates.map(d=>[d]);
  const reader=createSlotReader({classes:mine,combo,studentId:sid,allClasses:cards});
  return dates.map(d=>{
    const st=reader.status(d);
    if(!(st&&st.isReprogWithDate&&st.terminalDate)) return [d];
    const path=Array.isArray(st.reschedulePath)&&st.reschedulePath.length>1?st.reschedulePath:[d,st.terminalDate];
    return path[path.length-1]===st.terminalDate?path:[...path,st.terminalDate];
  });
};
const effectivePaymentDates=(student,payment,cards)=>paymentDateChains(student,payment,cards).map(c=>c[c.length-1]);
// Months the Detalles selector offers — present/future and still-open operations only, never a
// history browser: every unpaid past month since the combo started (open debt), the current month and
// the next two, paid months still inside the void window, and half-done voids of any age. Sorted, unique.
const buildDetallesMonthOptions=(combo,student,expenses)=>{
  const cur=TODAY_DATE.slice(0,7);
  const start=(combo.date||TODAY_DATE).slice(0,7);
  const set=new Set();
  getMensualidades(combo).forEach(m=>{
    const st=resolveDetallesMonth(combo,m.mes,student,expenses);
    if(st.kind==="incompleta") set.add(m.mes);
    else if(st.kind==="pagado"){ if(st.voidWindowOpen) set.add(m.mes); }
    else if(m.mes<cur) set.add(m.mes);
  });
  for(let i=0;i<=2;i++){ const mes=mensualAddMonths(cur,i); if(mes>=start) set.add(mes); }
  if(set.size===0) set.add(start);
  return [...set].sort();
};
const MENSUAL_PAYMENT_MESSAGES={
  "invalid":"Revisá el mes, la fecha de pago y el monto.",
  "combo-unresolved":"No se pudo identificar de forma inequívoca la mensualidad de este alumno. No se registró ningún pago.",
  "changed":"El pago cambió desde que se abrió esta pantalla. Cerrá y volvé a intentarlo.",
  "before-start":"Ese mes es anterior al inicio de la mensualidad de este alumno.",
  "ambiguous":"No se pudo verificar de forma inequívoca el estado de este período. No se registró ningún pago.",
  "already-paid":"Este período ya está pagado.",
  "void-incomplete":"Este período tiene una anulación incompleta. Usá \"Completar anulación\" en el Historial de Pagos antes de registrar un nuevo pago.",
  "inactive":"Este alumno fue marcado como inactivo. Cerrá y volvé a intentar.",
  "amount-past-month":"El monto para próximos pagos solo puede guardarse desde el mes actual en adelante.",
  "amount-unchanged":"Ese ya es el monto vigente para ese mes.",
};
const mensualPaymentMessage=(reason,detail)=>reason==="skip-month"&&detail&&detail.mes
  ?"Primero debés registrar el pago de "+mensualPeriodLabel(detail.mes)+"."
  :(MENSUAL_PAYMENT_MESSAGES[reason]||"No se pudo registrar el pago. No se registró ningún cambio.");

const WEEK_AGO=(()=>{const d=new Date();d.setDate(d.getDate()-7);return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0");})();

// isClassDone: src/schedule/slotStatus.js

// Attendance status for a student chip on an Agenda class card, for the occurrence c.date.
// Paused/cancelled/reprogramming states always win — never assume Present for those.
// Otherwise: explicit attendanceLog entry wins; past-with-no-record defaults to Presente (existing
// business default used elsewhere, e.g. getAccountCounters); future/within-margin stays neutral (null).
const getAttendanceChipStatus=(c,sid)=>{
  const isPaused=c.paused||c.cancelType==="paused";
  const isCancelled=c.cancelled&&c.cancelType==="cancelled";
  const isReprog=c.cancelled&&c.cancelType==="cancelled_reprog";
  if(isPaused||isCancelled||isReprog) return null;
  const log=(c.attendanceLog||[]).find(e=>e.date===c.date);
  if(log){
    if((log.present||[]).includes(sid)) return "presente";
    if((log.ausente_dada||[]).includes(sid)) return "ausente_dada";
    if((log.ausente_reprog||[]).includes(sid)) return "ausente_reprog";
  }
  // Stage 2.1: an advance absence notice of THIS card (class and real date) shows its status, also before the class;
  // the day's attendance listing the student always wins (above).
  const notice=noticeOf(c,c.date,sid);
  if(notice) return notice.status;
  if(log){
    // An explicit absence always wins (checked above); a student who isn't in ANY of the three
    // arrays for a day that already has a log — e.g. added to the class after attendance was
    // taken — is unmarked, not absent: defaults to presente, same as AttModal's own initializer
    // already does. This is a display-only default: attendanceLog itself is never touched here,
    // and reopening AttModal for the same day still shows the same unmarked state until saved.
    return "presente";
  }
  return isClassDone(c.date,c.timeEnd||"23:59")?"presente":null;
};
const ATT_CHIP_STYLE={
  presente:{bg:"#E8F5E9",color:"#2E7D32",icon:"✓"},
  ausente_reprog:{bg:"#E8EAF6",color:"#3949AB",icon:"↻"},
  ausente_dada:{bg:"#FFEBEE",color:"#C62828",icon:"!"},
};

// Currency formatting
const _cur={v:"₲"};
const formatNum=(n,cur)=>{
  const abs=Math.floor(Math.abs(parseInt(n)||0));
  const str=abs.toString();
  const sep=["₲","R$","€","$U","S/"].includes(cur)?".":","
  return str.replace(/\B(?=(\d{3})+(?!\d))/g,sep);
};
const getCUR=()=>_cur.v;
const setCUR=(v)=>{_cur.v=v;};
const fmtMoney=(amount)=>{const c=_cur.v;return c+" "+formatNum(amount,c);};
const fmtMoneyShort=(amount)=>{const c=_cur.v;return c+" "+formatNum(amount,c);};

// Money input that formats as you type
// showZero: render an explicit 0 as "0" instead of an empty field (a mensual amount of ₲0 is a real,
// valid amount there); every other caller keeps showing 0 as empty.
function MoneyInput({value, onChange, placeholder, style, showZero=false}) {
  const cur=getCUR();
  const formatted=(value||(showZero&&value===0))?formatNum(value,cur):"";
  const [display,setDisplay]=useState(formatted);
  const [lastValue,setLastValue]=useState(value);
  // Sync when value changes externally
  if(value!==lastValue){
    setLastValue(value);
    setDisplay(formatted);
  }
  const handleChange=(e)=>{
    const raw=e.target.value.replace(/[^0-9]/g,"");
    const num=parseInt(raw)||0;
    setDisplay(raw===""?"":formatNum(num,cur));
    onChange(num);
  };
  return <input type="text" inputMode="numeric" value={display} onChange={handleChange} placeholder={placeholder||"0"} style={style}/>;
}

// Day-of-month (1–31) input for DÍA DE COBRO MENSUAL. Keeps the typed text locally so the field can be
// empty/invalid WHILE editing and reports only valid days (number 1–31) to onChange. On blur, an invalid
// text restores the day the field had when editing started — also undoing any valid intermediate step
// (deleting "20" passes through "2"). The old inline `parseInt(v)||1` turned the empty state into a
// sticky 1. External value changes re-sync, like MoneyInput.
function DayOfMonthInput({ value, onChange, style }) {
  const [text,setText]=useState(value==null?"":String(value));
  const [lastValue,setLastValue]=useState(value);
  const startRef=useRef(null);
  if(value!==lastValue){
    setLastValue(value);
    setText(value==null?"":String(value));
  }
  const isDay=n=>Number.isInteger(n)&&n>=1&&n<=31;
  return <input type="number" min="1" max="31" value={text} onFocus={()=>{startRef.current=value;}} onChange={e=>{
    const t=e.target.value.replace(/\D/g,"").slice(0,2);
    setText(t);
    const n=parseInt(t,10);
    if(isDay(n)&&n!==value) onChange(n);
  }} onBlur={()=>{
    const start=startRef.current??value;
    startRef.current=null;
    if(isDay(parseInt(text,10))) return;
    setText(start==null?"":String(start));
    if(isDay(start)&&start!==value) onChange(start);
  }} style={style} placeholder="Día 1-31"/>;
}

// Hide number input spinners globally
const styleEl=document.createElement('style');
styleEl.textContent='input[type=number]::-webkit-inner-spin-button,input[type=number]::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}input[type=number]{-moz-appearance:textfield}*{font-family:Inter,system-ui,sans-serif;-webkit-font-smoothing:antialiased}';
document.head.appendChild(styleEl);

const ALL_DAYS = ["Lun","Mar","Mié","Jue","Vie","Sáb","Dom"];
const DAY_LABELS = ["L","M","M","J","V","S","D"];
const MONTHS = ["Enero","Febrero","Marzo","Abril","Mayo","Junio","Julio","Agosto","Septiembre","Octubre","Noviembre","Diciembre"];

const INIT_STUDENTS = [];
const INIT_CLASSES = [];

const _nowM=(()=>{const d=new Date();return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0");})();
const EXPENSES = [];

// Global date formatter: "Martes 21 Jul"
const _wDFull=["Domingo","Lunes","Martes","Miércoles","Jueves","Viernes","Sábado"];
const _mNShort=["Ene","Feb","Mar","Abr","May","Jun","Jul","Ago","Sep","Oct","Nov","Dic"];
const fmtDate=(ds)=>{const d=new Date(ds+"T12:00:00");return _wDFull[d.getDay()]+" "+d.getDate()+" "+_mNShort[d.getMonth()];};

// resolveRescheduleChain / resolveComboDateStatus / traceRescheduleHistory: src/schedule/rescheduleChain.js

// interpretContractDate: src/schedule/slotStatus.js

// resolveContractSlotStatus: src/schedule/slotStatus.js (read through createSlotReader)

// Shared paid-status assignment for the slots of ONE combo (Cobros counters, Cobros
// list and the student/family "Mis Clases" cards all use it). Payment and pause are
// independent: a paused slot keeps its paid status. The only paused slots that stop
// consuming a paid unit are those already displaced by a replacement date
// (combo.dates longer than combo.total — same relation applyGuard uses), earliest
// first, so a resume never moves Pagadas. Returns paymentAt(idx) -> {isPaid,isDisplaced,displayPaid}.
// isPaid is the COUNTER truth (a slot's payment is counted once: a displaced historical date
// never counts, its replacement does). displayPaid is presentation only: a displaced historical
// date and its replacement belong to the same contractual slot, so both read Pagada when that
// slot was paid; the displaced date's own paid status is its position among the ORIGINAL slots
// (combo dates that are not resume replacements).
const resolveSlotPayments=(dates,combo,paidCount,slotFor)=>{
  const displaced=new Set(dates.filter(dd=>slotFor(dd).isCompensated));
  const excess=Math.max(0,dates.length-(combo.total||dates.length));
  if(displaced.size<excess) for(const dd of dates){ if(displaced.size>=excess) break; if(!displaced.has(dd)&&slotFor(dd).isPaused) displaced.add(dd); }
  const isBillable=dd=>!slotFor(dd).isCancelled&&!displaced.has(dd);
  const cancelledLeftover=Math.max(0,paidCount-dates.filter(isBillable).length);
  const replacementSet=new Set((combo.resumeOperations||[]).flatMap(op=>op.replacementDates||[]));
  const originalDates=replacementSet.size?dates.filter(dd=>!replacementSet.has(dd)):dates.slice(0,Math.min(dates.length,combo.total||dates.length));
  return (idx)=>{
    const dd=dates[idx];
    const isDisplaced=displaced.has(dd);
    const before=dates.slice(0,idx);
    const isPaid=isDisplaced?false:slotFor(dd).isCancelled?before.filter(x=>slotFor(x).isCancelled).length<cancelledLeftover:before.filter(isBillable).length<paidCount;
    let displayPaid=isPaid;
    if(isDisplaced){
      const oi=originalDates.indexOf(dd);
      displayPaid=oi>=0&&originalDates.slice(0,oi).filter(x=>!slotFor(x).isCancelled).length<paidCount;
    }
    return {isPaid,isDisplaced,displayPaid};
  };
};

// resolveSlotGiven: src/schedule/slotStatus.js (read through createSlotReader)

// Visual history of ONE contractual slot: [original, ...every reschedule destination],
// depth 0..n. Presentation only — these are never economic rows (no number, no payment,
// no counter); the slot's display-paid status is simply repeated on every step. Intermediate steps are
// "reprogrammed"; the terminal carries its real state: paused, cancelled, pending
// ("A Reprogramar", also an inconsistent chain) or, for a live destination, done/scheduled.
// classId (stage 2.0): the slot's own class — a reprogrammed step's attendance is read only there.
const buildSlotHistoryRows=(slot,displayPaid,isGiven,myClasses,studentId,timeEnd,classId)=>{
  const path=slot.reschedulePath&&slot.reschedulePath.length?slot.reschedulePath:[slot.originalDate];
  return path.map((date,depth)=>{
    const isTerminal=depth===path.length-1;
    let status;
    if(!isTerminal) status="reprogrammed";
    else if(slot.terminalStatus==="paused") status="paused";
    else if(slot.terminalStatus==="cancelled") status="cancelled";
    else if(slot.terminalStatus==="pending"||slot.terminalStatus==="inconsistent") status="pending";
    // Stage 1d: a slot moved for this student (recovery/extension) is done only by explicit attendance there (isGiven).
    else if(slot.studentMoves) status=isGiven?"done":"scheduled";
    else if(depth===0) status=isGiven?"done":"scheduled";
    else {
      let done;
      if(classId!==undefined&&classId!==null){
        const given=givenByReading(readAttendance({classes:myClasses,classId,date,studentId}),date,timeEnd);
        done=given!==null?given:isClassDone(date,timeEnd);
      } else {
        const att=myClasses.flatMap(cls=>cls.attendanceLog||[]).find(e=>e.date===date);
        done=att?((att.present||[]).includes(studentId)||(att.ausente_dada||[]).includes(studentId)):isClassDone(date,timeEnd);
      }
      status=done?"done":"scheduled";
    }
    return {date,depth,status,isPaid:!!displayPaid,isTerminal};
  });
};

// Rows of the student/family "Mis Clases" cards: one row per ORIGINAL contractual date
// (combo.dates), built with the same shared helpers as Cobros so both views agree.
// The reschedule path/terminal are information only — never extra economic rows.
// allClasses (optional): every class, so a slot moved to another group (slotMoves) is read at its destination.
const buildPersonSlotRows=(person,personClasses,todayDate,allClasses)=>{
  // comboIndex/sourceClassId: which combo a row belongs to (two combos can share a date). Stage 2.0 follow-up.
  const rows=(person.combos||[]).map((c,comboIndex)=>({c,comboIndex})).filter(({c})=>c.total>0&&c.packType!=="mensual").flatMap(({c,comboIndex})=>{
    const seen=new Set();
    const dates=(c.dates||[]).filter(d=>{if(seen.has(d))return false;seen.add(d);return true;});
    const paidCount=c.paidCount!==undefined?c.paidCount:(c.paid?c.total:0);
    // Shared slot reader (src/schedule/slotStatus.js): the same status + given rule as before, in one place.
    const reader=createSlotReader({classes:personClasses,combo:c,studentId:person.id,allClasses});
    const slotFor=reader.status;
    const paymentAt=resolveSlotPayments(dates,c,paidCount,slotFor);
    return dates.map((d,i)=>{
      const slot=slotFor(d);
      const {isPaid:paidByPosition,isDisplaced,displayPaid:displayByPosition}=paymentAt(i);
      // Individual is deliberately not extended: its cancelled slots are never paid here.
      const isPaid=slot.isCancelled?(c.packType==="combo"&&paidByPosition):paidByPosition;
      const displayPaid=slot.isCancelled?isPaid:displayByPosition;
      // Safe class deletion: an unpaid slot of a deleted date is no row (it is never debt).
      if(slot.isDeleted&&!isPaid) return null;
      const isGiven=reader.isGiven(d);
      const timeEnd=reader.timeEndFor(d);
      return {date:d,isPaid,displayPaid,isDisplaced,isGiven,isPast:d<=todayDate,isPaused:slot.isPaused,isCompensated:slot.isCompensated,isCancelledClass:slot.isCancelled,isReprogWithDate:slot.isReprogWithDate,isReprogNoDate:slot.isReprogNoDate,rescheduledTo:slot.rescheduledTo||null,terminalDate:slot.terminalDate,reschedulePath:slot.reschedulePath,terminalStatus:slot.terminalStatus,historyRows:buildSlotHistoryRows(slot,displayPaid,isGiven,personClasses,person.id,timeEnd,slotClassId(personClasses,c,d)),comboIndex,sourceClassId:c.sourceClassId};
    });
  }).filter(Boolean).sort((a,b)=>a.date.localeCompare(b.date));
  // One row per combo and date (previously one per DATE across combos, which hid the second combo's slot on a shared date).
  const seen2=new Set();
  return rows.filter(d=>{const k=d.comboIndex+"|"+d.date;if(seen2.has(k))return false;seen2.add(k);return true;});
};

// Agenda-only reading of ONE expanded occurrence card, layered on the shared Cobros helpers
// (never a second chain resolver, and it never changes which occurrences exist):
// - reprogSettledTo: the card is a step of a reschedule chain whose terminal is paused or
//   definitively cancelled. expandClasses only resolves chains that end on a live date, so such a
//   step arrives with rescheduledTo=null and read as "A Reprogramar"; it already HAS a
//   destination, the terminal, and reads as Reprogramada. A chain that really ends pending (or
//   is inconsistent) is left as it was.
// - payment: "paid" for a paused terminal (still active or already replaced by a resume) or a
//   resume replacement date whose contractual slot is paid, else null.
const resolveAgendaCardStatus=(card,students,classes,todayDate)=>{
  const dc=card.dateCancellations||{};
  const own=dc[card.date]||null;
  let reprogSettledTo=null;
  if(own&&own.cancelType==="cancelled_reprog"&&own.rescheduledTo&&!card.rescheduledTo){
    const r=interpretContractDate(dc,card.date);
    if(r.terminalStatus==="paused"||r.terminalStatus==="cancelled") reprogSettledTo=r.terminalDate;
  }
  let payment=null;
  const isPausedCard=!!(card.paused||card.cancelType==="paused");
  const isLiveCard=!card.cancelled&&!isPausedCard;
  // A paused date already replaced by a resume is history (its contractual slot lives on the
  // replacement). The slot reading also honours resumeOperations when compensatedBy was lost.
  let isCompensated=isPausedCard&&!!(own&&own.compensated);
  // Only combos and rows of THIS card's class (a legacy combo without sourceClassId keeps matching by date).
  const cardSeries=card._seriesId!==undefined?card._seriesId:card.id;
  const ofCard=r=>r.sourceClassId===undefined||String(r.sourceClassId)===String(cardSeries);
  for(const sid of card.students||[]){
    const st=students.find(s=>s.id===sid);
    if(!st) continue;
    const isReplacement=isLiveCard&&(st.combos||[]).some(c=>ofCard(c)&&(c.resumeOperations||[]).some(op=>(op.replacementDates||[]).includes(card.date)));
    if(!isPausedCard&&!isReplacement) continue;
    const rows=buildPersonSlotRows(st,classes.filter(c=>c.students&&c.students.includes(sid)),todayDate,classes);
    const row=isPausedCard?rows.find(r=>ofCard(r)&&r.terminalStatus==="paused"&&r.terminalDate===card.date):rows.find(r=>ofCard(r)&&r.date===card.date);
    if(!row) continue;
    payment=row.displayPaid?"paid":null;
    if(isPausedCard) isCompensated=isCompensated||!!row.isCompensated;
    break;
  }
  return {reprogSettledTo,payment,isCompensated};
};
// Which Agenda menu a card gets, from the SAME per-card reading (never a second interpretation):
// a reprogrammed origin/step that already has a destination (live or paused/cancelled terminal), a
// paused date already replaced by a resume, and a past definitive cancellation are history —
// read-only, no menu. Everything else keeps its existing menu (normal/terminal: Editar, Asistencia,
// Pausar, Reprogramar/Cancelar; really pending: Asignar fecha; active pause: Reanudar).
const resolveAgendaMenu=(card,agSt,weekAgo)=>{
  const isPaused=!!(card.paused||card.cancelType==="paused");
  const isReprog=!!card.cancelled&&card.cancelType==="cancelled_reprog";
  if(isReprog&&(card.rescheduledTo||agSt.reprogSettledTo)) return {kind:"history-reprog",readOnly:true};
  if(isPaused&&agSt.isCompensated) return {kind:"paused-compensated",readOnly:true};
  if(card.cancelled&&card.cancelType==="cancelled"&&card.date<weekAgo) return {kind:"cancelled-history",readOnly:true};
  return {kind:isReprog?"pending":isPaused?"paused-active":card.cancelled?"cancelled":"normal",readOnly:false};
};
// Payment chip of an Agenda card, same colours/labels as the Cobros slot badge (compact).
const agendaPaymentChip=(payment,fontSize)=>payment?(()=>{const b=slotPaymentBadge({isPaid:payment==="paid",isPaused:false},true);return <span data-agenda-payment={payment} style={{fontSize,padding:"2px 7px",borderRadius:10,background:b.bg,color:b.color,fontWeight:700,flexShrink:0}}>{b.label}</span>;})():null;

// Resolves a student's contracted combo dates to their EFFECTIVE dates — the
// real terminal of any reschedule chain each date has gone through. combo.dates
// itself is never touched by this — it stays the original contractual
// universe; this only tells a caller like the pause interceptor which of a
// class's future c.occurrences correspond to this student's still-pending
// sessions. A chain that cycles, or that terminates on its own further-pending
// "cancelled_reprog" entry with no rescheduledTo yet ("a reprogramar sin
// fecha"), contributes nothing — same as expandClasses never fabricating a
// live card for those. Only a terminal with no dateCancellations entry at all
// (cancelInfo===null, a genuinely live date) counts — a terminal that is
// itself paused is NOT a "live occurrence to match against c.occurrences";
// ResumeModal (via resolveComboDateStatus directly) is what needs to see it.
const resolveEffectiveComboDates=(comboDates,dateCancellations)=>{
  const effective=new Set();
  (comboDates||[]).forEach((d0)=>{
    const {terminal,cancelInfo,broken}=resolveComboDateStatus(dateCancellations,d0);
    if(!broken&&cancelInfo===null) effective.add(terminal);
  });
  return effective;
};

// Resolves the paused terminals a resume action must compensate for — the
// exact same computation ResumeModal itself uses (focal student =
// cls.students[0]'s last non-mensual combo, each contracted date resolved to
// its effective terminal via resolveComboDateStatus, only "paused, not yet
// compensated" terminals count, deduped and sorted). Factored out so the
// durable-planned-resume detection effect (pause-with-an-upfront-date;
// Agenda's plannedResume-scanning effect) computes pausedDates the SAME way
// as the manual "Reanudar" button, instead of a second, divergent
// computation over raw occurrences/dateCancellations — both paths must
// agree on which terminals a resume covers. `resumeDate`, when given, keeps
// only terminals strictly before it (or all of them if none precede it) —
// mirrors ResumeModal.handleConfirm's own rule.
const resolvePausedDatesForResume=(cls,students,resumeDate)=>{
  const studentId=(cls.students||[])[0];
  const student=students.find(s=>s.id===studentId);
  const combos=(student?.combos||[]).filter(c=>c.total>0&&c.packType!=="mensual");
  const lastCombo=combos[combos.length-1];
  const dc=cls.dateCancellations||{};
  const pausedTerminals=new Set();
  (lastCombo?.dates||[]).forEach((d0)=>{
    const {terminal,cancelInfo,broken}=resolveComboDateStatus(dc,d0);
    if(broken||!terminal) return;
    if(cancelInfo&&cancelInfo.cancelType==="paused"&&!cancelInfo.compensated) pausedTerminals.add(terminal);
  });
  const pausedDates=[...pausedTerminals].sort();
  if(!resumeDate) return pausedDates;
  // Verification finding: this used to fall back to "no paused date precedes
  // resumeDate? then treat ALL of them as needing a replacement" — silently
  // generating replacement dates for sessions the coach's chosen resumeDate
  // already placed on/after the return-to-Programada side. Only dates
  // strictly before resumeDate ever need a replacement; there is no
  // fallback — an empty result is a real, valid answer (see runResumeOperation's
  // pCount===0 handling, case E).
  return pausedDates.filter(d=>d<resumeDate);
};

// ---- Class weekday validation (pure) — the single source of truth for "does this set of days
// let a date generator find anything at all". Centralizes what several call sites (NewClassModal,
// EditClassScreen, createNewClass, updateStudentPacks, PagoModal) each used to check inline via
// `days.length===0`, which only catches a genuinely empty array — never a corrupted one (unknown
// strings, blanks, duplicates). Any of those, once mapped through a day-name lookup, produces a
// Set containing `undefined` — non-empty, so a naive `dowSet.size===0` guard downstream never
// fires, yet `dowSet.has(realDayNumber)` is never true either: a `while` loop scanning day-by-day
// for a match then never terminates. normalizeValidClassDays keeps only names the app's own
// calendar recognizes (the canonical format used everywhere `days` already appears: an array of
// "Dom"/"Lun"/"Mar"/"Mié"/"Jue"/"Vie"/"Sáb"; "Mie" without the accent — the alias
// RESUME_DAY_MAP already tolerates — is accepted too and normalized to "Mié"), preserves input
// order, and drops duplicates — so every dowSet built from its output is guaranteed to contain
// only real 0-6 day numbers or be genuinely empty, never a false-non-empty trap.
const CLASS_DAY_MAP={"Dom":0,"Lun":1,"Mar":2,"Mié":3,"Jue":4,"Vie":5,"Sáb":6};
const CLASS_DAY_ALIASES={"Mie":"Mié"};
const normalizeValidClassDays=(days)=>{
  if(!Array.isArray(days)) return [];
  const seen=new Set();
  const out=[];
  days.forEach(d=>{
    if(typeof d!=="string") return;
    const trimmed=d.trim();
    const canonical=CLASS_DAY_ALIASES[trimmed]||trimmed;
    if(!Object.prototype.hasOwnProperty.call(CLASS_DAY_MAP,canonical)) return;
    if(seen.has(canonical)) return;
    seen.add(canonical);
    out.push(canonical);
  });
  return out;
};
const hasValidClassDays=(days)=>normalizeValidClassDays(days).length>0;
// Same canonical map, as a Set<number> ready for a date-scanning loop — guaranteed either empty
// (no valid days: callers must stop before scanning, never loop hoping to find a match) or
// containing only real 0-6 weekday numbers (a bounded scan is always guaranteed to find enough
// matches within any 7-day window).
const classDowSetFrom=(days)=>new Set(normalizeValidClassDays(days).map(d=>CLASS_DAY_MAP[d]));
const NO_VALID_CLASS_DAYS_MESSAGE="Seleccioná al menos un día de clase.";
const NO_CALENDAR_PAGO_MESSAGE="Esta clase no tiene días configurados. Editá la clase y seleccioná al menos un día antes de continuar.";
const NO_CALENDAR_REPROG_MESSAGE="Esta clase no tiene días configurados. Editá la clase y seleccioná al menos un día antes de reprogramarla.";

// ---- Resume replacement dates: collision-free generation and audit (pure) ----
const RESUME_DAY_MAP={"Dom":0,"Lun":1,"Mar":2,"Mie":3,"Mié":3,"Jue":4,"Vie":5,"Sáb":6};
// Filters unrecognized entries BEFORE building the Set — an unmapped name must never leave a
// `undefined` inside dowSet (that would make computeResumeReplacementDates's own dowSet.size===0
// check never fire while also never matching a real weekday, the exact infinite/never-terminating
// trap this whole file's date generators are being hardened against).
const resumeDowSet=(days)=>new Set((days||[]).filter(d=>Object.prototype.hasOwnProperty.call(RESUME_DAY_MAP,d)).map(d=>RESUME_DAY_MAP[d]));
const isoOfDate=(x)=>x.getFullYear()+"-"+String(x.getMonth()+1).padStart(2,"0")+"-"+String(x.getDate()).padStart(2,"0");
// Every date a contracted slot occupies: its original date, each reschedule step and the terminal.
const collectSlotPathDates=(dates,dc)=>{
  const occupied=new Set();
  (dates||[]).forEach(d0=>{ traceRescheduleHistory(dc,d0).path.forEach(d=>occupied.add(d)); });
  return occupied;
};
// Every date a combo occupies: its own dates, every step/terminal of their reschedule chains, and the dates its
// resume operations paused or replaced. Single definition shared by "Mover al final del paquete" (occupied set)
// and getComboEffectiveEnd, so "what the package occupies" is never defined twice.
const collectComboOccupiedDates=(combo,dc)=>{
  const occupied=new Set();
  const dates=Array.isArray(combo.dates)?combo.dates:[];
  dates.forEach(d=>occupied.add(d));
  collectSlotPathDates(dates,dc).forEach(d=>occupied.add(d));
  (Array.isArray(combo.resumeOperations)?combo.resumeOperations:[]).forEach(op=>{(op.replacementDates||[]).forEach(d=>occupied.add(d));(op.pausedDates||[]).forEach(d=>occupied.add(d));});
  return occupied;
};
const isValidIsoDate=(d)=>{
  if(typeof d!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const x=new Date(d+"T12:00:00");
  return !isNaN(x.getTime())&&isoOfDate(x)===d;
};
// Effective end of a combo = the latest date it occupies (collectComboOccupiedDates): each contracted date followed
// through its dateCancellations chain to the terminal, plus the replacement dates of the combo's OWN resume operations.
// A pending reprogramming (no destination) and a definitive cancellation keep their own date. `dcCandidates` = the
// dateCancellations objects that may describe this combo's slots (normally one). Never guesses: returns
// {ok:true,end} (end null when the combo holds no dates) or {ok:false,reason:"invalid-combo"|"broken-chain"|"invalid-date"|"ambiguous"}.
const getComboEffectiveEnd=(combo,dcCandidates)=>{
  if(!combo||typeof combo!=="object") return {ok:false,reason:"invalid-combo"};
  const cands=Array.isArray(dcCandidates)&&dcCandidates.length>0?dcCandidates:[{}];
  const ends=[];
  for(const dc of cands){
    for(const d0 of (Array.isArray(combo.dates)?combo.dates:[])){
      if(traceRescheduleHistory(dc,d0).broken) return {ok:false,reason:"broken-chain"};
    }
    let end=null;
    for(const d of collectComboOccupiedDates(combo,dc)){
      if(!isValidIsoDate(d)) return {ok:false,reason:"invalid-date"};
      if(end===null||d>end) end=d;
    }
    ends.push(end);
  }
  if(ends.some(e=>e!==ends[0])) return {ok:false,reason:"ambiguous"};
  return {ok:true,end:ends[0]};
};
// dateCancellations that can describe a combo's slots — the same lookup resolveContractSlotStatus uses (the
// combo.sourceClassId series first, else the card on each contracted date), deduped by series.
const getComboDcCandidates=(myClasses,combo)=>{
  const list=myClasses||[];
  const bySeries=new Map();
  const add=cl=>{if(cl&&cl.dateCancellations){const k=cl._seriesId!==undefined?cl._seriesId:cl.id;if(!bySeries.has(k)) bySeries.set(k,cl.dateCancellations);}};
  if(combo&&combo.sourceClassId!==undefined){
    const series=list.find(cl=>cl.id===combo.sourceClassId||cl._seriesId===combo.sourceClassId);
    if(series&&series.dateCancellations){add(series);return [...bySeries.values()];}
  }
  (combo&&Array.isArray(combo.dates)?combo.dates:[]).forEach(d0=>add(list.find(cl=>cl.date===d0)));
  return [...bySeries.values()];
};
const renewalBlockedMessage=(reason)=>{
  if(reason==="no-calendar") return "No se pudieron generar las fechas del combo nuevo: la clase del alumno no tiene días válidos en el calendario. No se creó el combo nuevo.";
  return "No se pudo determinar con seguridad el final del combo anterior (reprogramaciones inconsistentes o ambiguas). No se creó el combo nuevo.";
};
// Dates of a renewed combo: the next `combo.total` class days strictly after the previous combo's EFFECTIVE end
// (never its last original date — a reprogrammed slot can end later). Both "Renovar combo" entry points of Cobros
// call this, so they can never disagree. Returns {ok:true,dates} | {ok:false,reason}; on failure the caller creates
// nothing. An empty / weekday-less `dowSet` is "no-calendar" (checked up front — nothing is scanned); with at least
// one valid weekday every date is found within 7 days, so the scan is bounded by total*7.
const buildRenewalDates=({combo,dcCandidates,dowSet,fallbackDate})=>{
  const endInfo=getComboEffectiveEnd(combo,dcCandidates);
  if(!endInfo.ok) return endInfo;
  if(![...dowSet].some(n=>Number.isInteger(n)&&n>=0&&n<=6)) return {ok:false,reason:"no-calendar"};
  const dates=[];
  const cur=new Date((endInfo.end||fallbackDate)+"T12:00:00");
  cur.setDate(cur.getDate()+1);
  for(let scanned=0;dates.length<combo.total;scanned++){
    if(scanned>combo.total*7+7) return {ok:false,reason:"no-calendar"};
    if(dowSet.has(cur.getDay())) dates.push(isoOfDate(cur));
    cur.setDate(cur.getDate()+1);
  }
  return {ok:true,dates};
};
// Replacement dates for a resume: the same walk as always (weekday of the class, starting at the
// resume date, or right after the combo's last date when that is later) but never on a date that
// is already taken — a slot's original/step/terminal date (a paused terminal on/after the resume
// date goes back to Programada, so it is taken too), a date already in any combo.dates, or a date
// cancelled/reprogrammed/compensated-paused. An ORPHAN paused date (no slot) is free: the resume
// un-pauses it. Returns null when not enough free dates exist inside a bounded window.
// `combos` = every non-mensual combo of the student, `dates` = the target combo's dates.
const computeResumeReplacementDates=({combos,dates,dc,dowSet,resumeDate,pCount})=>{
  // No valid weekday to scan for — never fall back to "match every day" (an invented calendar);
  // null is this function's own established "couldn't find enough dates" signal, so every caller
  // already handles this the same way it handles a genuinely too-narrow bounded window.
  if(dowSet.size===0) return null;
  const occupied=new Set();
  (combos||[]).forEach(c=>{ (c.dates||[]).forEach(d=>occupied.add(d)); collectSlotPathDates(c.dates,dc).forEach(d=>occupied.add(d)); });
  const lastComboDate=(dates||[]).reduce((m,d)=>(m===null||d>m)?d:m,null);
  const startFrom=lastComboDate&&lastComboDate>=resumeDate?lastComboDate:resumeDate;
  const cur=new Date(startFrom+"T12:00:00");
  if(lastComboDate&&lastComboDate>=resumeDate) cur.setDate(cur.getDate()+1);
  const isFree=(ds)=>{
    if(occupied.has(ds)) return false;
    const e=dc&&dc[ds];
    return !e||(e.cancelType==="paused"&&!e.compensated);
  };
  const out=[];
  for(let guard=0;out.length<pCount&&guard<1500;guard++){
    const ds=isoOfDate(cur);
    if(dowSet.has(cur.getDay())&&isFree(ds)) out.push(ds);
    cur.setDate(cur.getDate()+1);
  }
  return out.length<pCount?null:out;
};
// ---- "Mover al final del paquete": first free grey occurrence after the package (pure, read-only) ----
// Moves ONE contractual class of a "combo" to the first grey occurrence of the SAME series that lies after
// the effective end of every combo the series' students hold for that slot. Never creates occurrences,
// never touches combos/students; the only write a caller makes is dateCancellations[terminalDate] =
// {cancelType:"cancelled_reprog", rescheduledTo:date}, exactly like a manual reprogramación.
//   series   = the RAW class row (occurrences, dateCancellations, attendanceLog, students, id)
//   slotDate = the date the user acted on (a live slot, or any step of a chain whose terminal is pending)
//   knownSeriesIds = optional Set with the ids of the existing classes (see the sourceClassId rule below)
// Returns {ok:true,date,terminalDate,sourceClassId,affectedComboRefs,limitDate} | {ok:false,reason} with
// reason: no-series | not-eligible | not-combo | ambiguous | attended | elapsed | paused | no-slot.
const END_OF_PACKAGE_SCAN_LIMIT=1500;
const resolveEndOfPackageTarget=({series,students,slotDate,todayDate,knownSeriesIds})=>{
  const fail=(reason)=>({ok:false,reason});
  if(!series||!slotDate||!Array.isArray(series.occurrences)||series.occurrences.length===0) return fail("no-series");
  const dc=series.dateCancellations||{};
  const seriesId=series.id;
  // 1) Per student: the ONE combo of this series (or a legacy combo with no sourceClassId) that holds the slot.
  const affected=[];
  for(const sid of series.students||[]){
    const st=(students||[]).find(s=>s.id===sid);
    if(!st) continue;
    const cands=[];
    (st.combos||[]).forEach((combo,comboIndex)=>{
      if(!Array.isArray(combo.dates)) return;
      // Another series' combo is excluded only when its sourceClassId really names ANOTHER existing class
      // (knownSeriesIds). An orphan id (no such class) is legacy data: associated by dates, like an
      // undefined one, and still blocked as ambiguous when it is not the only candidate. Nothing is repaired.
      if(combo.sourceClassId!==undefined&&combo.sourceClassId!==seriesId&&(!knownSeriesIds||knownSeriesIds.has(combo.sourceClassId))) return;
      const slots=combo.dates.filter(d0=>traceRescheduleHistory(dc,d0).path.includes(slotDate));
      if(slots.length>1) cands.push({ambiguous:true});
      else if(slots.length===1) cands.push({combo,comboIndex,studentId:sid,slot:slots[0]});
    });
    if(cands.length===0) continue;
    if(cands.length>1||cands[0].ambiguous) return fail("ambiguous");
    affected.push(cands[0]);
  }
  if(affected.length===0) return fail("not-eligible");
  if(affected.some(a=>(a.combo.packType||"combo")!=="combo")) return fail("not-combo");
  // 2) The slot itself: a live date (acting on its current terminal) or a pending "A Reprogramar" chain.
  let terminalDate=null,pending=null;
  for(const a of affected){
    const r=resolveComboDateStatus(dc,a.slot);
    if(r.broken||!r.terminal) return fail("not-eligible");
    const info=r.cancelInfo;
    const isLive=info===null;
    const isPending=!!info&&info.cancelType==="cancelled_reprog"&&!info.rescheduledTo;
    if(!isLive&&!isPending) return fail("not-eligible"); // paused, compensated, definitive cancellation
    if(isLive&&r.terminal!==slotDate) return fail("not-eligible"); // historical step of a chain
    if(terminalDate!==null&&(terminalDate!==r.terminal||pending!==isPending)) return fail("ambiguous");
    terminalDate=r.terminal; pending=isPending;
  }
  const loggedDates=new Set((series.attendanceLog||[]).map(e=>e.date));
  if(!pending){
    const entry=(series.attendanceLog||[]).find(e=>e.date===terminalDate);
    if(todayDate&&terminalDate<todayDate){
      // A past class with no explicit record counts as Presente by default: blocked. With a record it is
      // movable only when EVERY affected student is explicitly "Ausente — No Dada" (attendanceLog.ausente_reprog:
      // the class was not given and owes a makeup) and the date is inside the manual-reprogram window (7 days).
      if(!entry) return fail("elapsed");
      const notGiven=affected.every(a=>(entry.ausente_reprog||[]).includes(a.studentId)&&!(entry.present||[]).includes(a.studentId)&&!(entry.ausente_dada||[]).includes(a.studentId));
      if(!notGiven) return fail("attended");
      const limit=new Date(todayDate+"T12:00:00"); limit.setDate(limit.getDate()-7);
      if(terminalDate<isoOfDate(limit)) return fail("elapsed");
    } else if(entry) return fail("attended"); // today / future: any record blocks, as before
  }
  // 3) An active (uncompensated) contractual pause after the slot blocks the operation.
  for(const a of affected){
    const ops=a.combo.resumeOperations||[];
    for(const d0 of a.combo.dates){
      const r=resolveComboDateStatus(dc,d0);
      if(r.broken||!r.terminal||!r.cancelInfo||r.cancelInfo.cancelType!=="paused") continue;
      const compensated=!!r.cancelInfo.compensated||ops.some(op=>(op.pausedDates||[]).includes(r.terminal));
      if(!compensated&&r.terminal>terminalDate) return fail("paused");
    }
  }
  // 4) Effective end of each affected combo (pending slots have no terminal and are left out of the max)
  //    and every date those combos occupy (slot paths, combo.dates, resume operations).
  const occupied=new Set();
  let limitDate="";
  for(const a of affected){
    collectComboOccupiedDates(a.combo,dc).forEach(d=>occupied.add(d));
    for(const d0 of a.combo.dates){
      const r=resolveComboDateStatus(dc,d0);
      if(r.broken||!r.terminal) continue;
      const info=r.cancelInfo;
      if(info&&info.cancelType==="cancelled_reprog"&&!info.rescheduledTo) continue;
      if(r.terminal>limitDate) limitDate=r.terminal;
    }
  }
  const chainTargets=new Set(Object.values(dc).map(e=>e&&e.rescheduledTo).filter(Boolean));
  // 5) First grey occurrence of THIS series that is free for every affected student.
  const occurrences=[...new Set(series.occurrences)].sort();
  let scanned=0;
  for(const g of occurrences){
    if(++scanned>END_OF_PACKAGE_SCAN_LIMIT) break;
    if(g<=limitDate||(todayDate&&g<=todayDate)) continue;
    if(occupied.has(g)||dc[g]||chainTargets.has(g)||loggedDates.has(g)) continue;
    const grey=affected.every(a=>isNextComboPending({id:seriesId,date:g,students:[a.studentId],dateCancellations:dc,_isRescheduledInstance:false},students,{classes:[series],knownSeriesIds,ignoreMensual:true}));
    if(!grey) continue;
    return {ok:true,date:g,terminalDate,sourceClassId:seriesId,limitDate,affectedComboRefs:affected.map(a=>({studentId:a.studentId,comboIndex:a.comboIndex,comboId:a.combo.id}))};
  }
  return fail("no-slot");
};
// Write-time guard: re-runs the resolver against the LATEST state and refuses (returns the outcome to
// hand back to the caller) unless the very date the user confirmed is still the target. Never picks
// another date. null = safe to write.
const guardEndOfPackageWrite=({series,students,slotDate,expectedDate,todayDate,knownSeriesIds})=>{
  const r=resolveEndOfPackageTarget({series,students,slotDate,todayDate,knownSeriesIds});
  return (r.ok&&r.date===expectedDate)?null:{status:"end-of-package-unavailable"};
};

// ---- "Volver a fecha original" (Agenda, original reprogrammed card) ----
// Undoes ONE direct reprogramming X -> Z of a series: the only thing it ever removes is dateCancellations[X].
// Pure and read-only; `todayDate` is always passed in (recomputed fresh by callers, never the module constant).
// Returns {ok:true,kind:"ok",originDate,destDate,studentIds} or {ok:false,kind,reason,...} where
//   kind "readonly" = not a reversible shape at all (legacy series, no/pending entry, multi-step chain, cycle, invalid data):
//                     the card stays read-only, no menu;
//   kind "blocked"  = a direct X -> Z relation that cannot be undone right now: the action shows disabled + reason.
const todayIso=()=>isoOfDate(new Date());
const REVERT_REPROG_MESSAGES={
  attendance:"No se puede volver: ya hay asistencia registrada en la fecha original o en la nueva fecha.",
  paused:"No se puede volver mientras haya una pausa o reanudación que involucre esta clase.",
  "past-origin":"No se puede volver: la fecha original ya pasó.",
  "past-destination":"No se puede volver: la nueva fecha es hoy o ya pasó.",
  "shared-destination":"No se puede volver: otra clase también fue reprogramada a la misma nueva fecha.",
  "origin-occupied":"No se puede volver: otra clase fue reprogramada a la fecha original.",
  "destination-cancelled":"No se puede volver: la nueva fecha figura como cancelada.",
  "write-pending":"Hay cambios pendientes de sincronizar. Esperá unos segundos e intentá de nuevo.",
  "destination-changed":"La reprogramación cambió. Cerrá y volvé a abrir la clase.",
};
const revertReprogMessage=(reason)=>REVERT_REPROG_MESSAGES[reason]||"Esta clase ya no puede volver a su fecha original.";
const resolveRevertReprogTarget=({series,students,originDate,todayDate})=>{
  const readonly=(reason)=>({ok:false,kind:"readonly",reason});
  if(!series||!isValidIsoDate(originDate)||!isValidIsoDate(todayDate)) return readonly("invalid");
  // Only the current (new) class format: occurrences + cancelledDates + dateCancellations.
  if(!Object.prototype.hasOwnProperty.call(series,"cancelledDates")||!Array.isArray(series.occurrences)||!series.occurrences.includes(originDate)) return readonly("not-applicable");
  const dc=series.dateCancellations;
  if(!dc||typeof dc!=="object") return readonly("not-applicable");
  const own=dc[originDate];
  if(!own||own.cancelType!=="cancelled_reprog"||!own.rescheduledTo) return readonly("not-applicable"); // pending (no destination) is out of scope
  const destDate=own.rescheduledTo;
  if(!isValidIsoDate(destDate)||destDate===originDate) return readonly("invalid");
  const trace=traceRescheduleHistory(dc,originDate);
  if(trace.broken||trace.path.length!==2) return readonly("chain"); // cycle or more than one hop
  const blocked=(reason)=>({ok:false,kind:"blocked",reason,originDate,destDate});
  const destEntry=dc[destDate];
  if(destEntry){
    if(destEntry.cancelType==="paused") return blocked("paused");
    if(destEntry.cancelType==="cancelled") return blocked("destination-cancelled");
    return readonly("chain"); // the destination is itself pending a reprogramming
  }
  // Attendance on either date, for ANY student (the log is per series/date).
  if((series.attendanceLog||[]).some(e=>e&&(e.date===originDate||e.date===destDate))) return blocked("attendance");
  // Pauses: any active (uncompensated) pause in the series, a pending plannedResume, or a resume operation of one
  // of its students that involves either date.
  if(Object.values(dc).some(e=>e&&e.cancelType==="paused"&&!e.compensated)) return blocked("paused");
  if(series.plannedResume&&!series.plannedResume.completed) return blocked("paused");
  for(const sid of series.students||[]){
    const st=(students||[]).find(s=>s.id===sid);
    if(!st) continue;
    for(const combo of (st.combos||[])){
      if(combo.sourceClassId!==undefined&&combo.sourceClassId!==series.id) continue;
      for(const op of (Array.isArray(combo.resumeOperations)?combo.resumeOperations:[])){
        const touched=[...(op.pausedDates||[]),...(op.replacementDates||[])];
        if(touched.includes(originDate)||touched.includes(destDate)) return blocked("paused");
      }
    }
  }
  if(originDate<todayDate) return blocked("past-origin");
  if(destDate<=todayDate) return blocked("past-destination");
  // Conflicts: another reprogramming that lands on the same destination, or on the original date.
  const others=Object.entries(dc).filter(([d,e])=>d!==originDate&&e&&e.cancelType==="cancelled_reprog"&&e.rescheduledTo);
  if(others.some(([,e])=>e.rescheduledTo===destDate)) return blocked("shared-destination");
  if(others.some(([,e])=>e.rescheduledTo===originDate)) return blocked("origin-occupied");
  return {ok:true,kind:"ok",originDate,destDate,studentIds:[...(series.students||[])]};
};
// Write-time guard: re-runs the resolver against the LATEST state; refuses (returns the outcome to hand back to the
// caller) unless the very relation the user confirmed (same origin, same destination) is still revertible. null = safe.
const guardRevertReprogWrite=({series,students,originDate,expectedDest,todayDate})=>{
  const r=resolveRevertReprogTarget({series,students,originDate,todayDate});
  if(r.ok) return r.destDate===expectedDest?null:{status:"revert-unavailable",reason:"destination-changed"};
  return {status:"revert-unavailable",reason:r.reason};
};
// Class-row update for a revert, kept pure so it can be verified in isolation. Removes ONLY dateCancellations[originDate]
// (the whole key when nothing remains) and recomputes `rescheduled` only if the row already carries it. Never mutates
// its input and never copies card/internal fields into the row.
const applyRevertReprogToClassRow=(c,originDate)=>{
  const dc={...(c.dateCancellations||{})};
  delete dc[originDate];
  let next;
  if(Object.keys(dc).length>0) next={...c,dateCancellations:dc};
  else { const {dateCancellations:_removed,...withoutDc}=c; next=withoutDc; }
  if(Object.prototype.hasOwnProperty.call(c,"rescheduled")) next={...next,rescheduled:Object.values(dc).some(e=>e&&e.cancelType==="cancelled_reprog"&&!!e.rescheduledTo)};
  return next;
};

// Defense against a resume that would (or did) place a replacement on a date another slot already
// occupies. Invariants of ONE resumeOperation, read against the combo that holds it: unique replacement dates,
// one per paused date, all on/after the resume date, all present in combo.dates, none landing on a
// date a contracted (non-replacement) slot already occupies, none shared with another operation.
const auditResumeOperation=(op,combos,dc)=>{
  const combo=(combos||[]).find(c=>(c.resumeOperations||[]).some(o=>o.id===op.id));
  const repl=op.replacementDates||[];
  const issues={duplicates:[],countMismatch:false,beforeResume:[],notInCombo:[],collisions:[],sharedWithOtherOps:[]};
  issues.duplicates=repl.filter((d,i)=>repl.indexOf(d)!==i);
  issues.countMismatch=repl.length!==(op.pausedDates||[]).length;
  issues.beforeResume=repl.filter(d=>op.resumeDate&&d<op.resumeDate);
  if(combo){
    issues.notInCombo=repl.filter(d=>!(combo.dates||[]).includes(d));
    const allRepl=new Set((combo.resumeOperations||[]).flatMap(o=>o.replacementDates||[]));
    const contract=(combo.dates||[]).filter(d=>!allRepl.has(d));
    const taken=collectSlotPathDates(contract,dc);
    (combos||[]).filter(c=>c!==combo).forEach(c=>collectSlotPathDates(c.dates,dc).forEach(d=>taken.add(d)));
    issues.collisions=[...new Set(repl.filter(d=>taken.has(d)))];
    const others=new Set((combo.resumeOperations||[]).filter(o=>o.id!==op.id).flatMap(o=>o.replacementDates||[]));
    issues.sharedWithOtherOps=repl.filter(d=>others.has(d));
  }
  const valid=!issues.duplicates.length&&!issues.countMismatch&&!issues.beforeResume.length&&!issues.notInCombo.length&&!issues.collisions.length&&!issues.sharedWithOtherOps.length;
  return {valid,issues,combo};
};
// Combo update for an operation: dates = combo.dates plus its replacements (sorted, deduped); the
// operation is appended unless the combo already holds it.
const applyOperationToCombo=(combo,operation)=>{
  const dates=[...new Set([...(combo.dates||[]),...operation.replacementDates])].sort();
  const ops=combo.resumeOperations||[];
  const resumeOperations=ops.some(o=>o.id===operation.id)?ops:[...ops,operation];
  return {...combo,dates,resumeOperations};
};

// Expand recurring classes into per-date virtual instances for display
// Expand recurring classes into per-date virtual instances for display
// NEW format: single object with occurrences + cancelledDates + rescheduledDates
// LEGACY format: one object per date, may have occurrences copied from spread — ignore it
const expandClasses=(classes)=>{
  const result=[];
  for(const c of classes){
    // New format classes have cancelledDates (added by new handleSaveClass)
    const isNewFormat=c.hasOwnProperty("cancelledDates");
    if(isNewFormat&&c.occurrences&&c.occurrences.length>0){
      // Safe class deletion: deleted dates are read with the existing semantics (src/schedule/deletedDates.js) and
      // their cards carry deletedOccurrence (hidden from Agenda, Dashboard and the portal's schedule; still read by
      // Cobros). A date whose reprogramming chain ends on a deleted date is hidden as well.
      const rawDc=c.dateCancellations||{};
      const dc=normalizeDeletedDates(rawDc);
      const resolveChain=(startDate)=>resolveRescheduleChain(dc,startDate);
      const isDeletedDate=(date)=>isDeletedEntry(rawDc[date])||!!resolveChain(date).cancelInfo?.deleted;
      // Per-occurrence resolved rescheduledTo: the fully-walked terminal date,
      // or absent when the chain doesn't land on a clean live date (broken
      // cycle, or terminates on its own "A Reprogramar sin fecha"/cancelled
      // entry) — those cases must never surface a phantom live card, and the
      // original occurrence falls back to showing "A Reprogramar" instead of
      // a stale/invented date.
      const resolvedReschTo={};
      // Collect rescheduled-to dates that aren't already in occurrences.
      // When the target date IS already an occurrence, don't create a second
      // card for it — instead flag it below so the existing occurrence absorbs
      // the "reprogramada" marker (avoids a duplicate card for the same date).
      // Only fully-resolved chain terminals reach this set — an intermediate
      // date that was itself later re-reprogrammed never gets its own "live"
      // card, and two chains converging on the same terminal collapse to one
      // entry (Set dedup).
      const reschDates=new Set();
      const rescheduledIntoOccurrence=new Set();
      for(const date of c.occurrences){
        const info=dc[date];
        if(!info||info.cancelType!=="cancelled_reprog"||!info.rescheduledTo) continue;
        const {date:finalDate,cancelInfo,broken}=resolveChain(date);
        if(!broken&&cancelInfo===null){
          resolvedReschTo[date]=finalDate;
          if(c.occurrences.includes(finalDate)) rescheduledIntoOccurrence.add(finalDate);
          else reschDates.add(finalDate);
        }
      }
      // Expand regular occurrences
      for(const date of c.occurrences){
        const log=(c.attendanceLog||[]).find(e=>e.date===date);
        const cancelInfo=dc[date]||null;
        const isChainedReprog=!!(cancelInfo&&cancelInfo.cancelType==="cancelled_reprog"&&cancelInfo.rescheduledTo);
        const resolvedTo=isChainedReprog?(resolvedReschTo[date]||null):(cancelInfo?.rescheduledTo||null);
        result.push({
          ...c,
          dateCancellations:dc,
          _seriesId:c.id,
          _virtualId:c.id+"_"+date,
          date,
          deletedOccurrence:isDeletedDate(date),
          cancelled:!!(cancelInfo&&cancelInfo.cancelType!=="paused"),
          cancelType:cancelInfo?.cancelType||null,
          rescheduledTo:resolvedTo,
          rescheduled:!!resolvedTo,
          paused:!!(cancelInfo&&cancelInfo.cancelType==="paused"),
          _isRescheduledInstance:rescheduledIntoOccurrence.has(date),
          attendanceLog:log?[log]:[],
          // Stage 2.2: this date's own time/court (class.occurrenceOverrides), never another date's.
          ...overrideCardFields(c,date),
        });
      }
      // Expand rescheduled-to dates (new class instances on the new day) —
      // only fully-resolved chain terminals reach this point (see reschDates above).
      for(const date of reschDates){
        const log=(c.attendanceLog||[]).find(e=>e.date===date);
        result.push({
          ...c,
          dateCancellations:dc,
          _seriesId:c.id,
          _virtualId:c.id+"_"+date,
          date,
          deletedOccurrence:isDeletedDate(date),
          cancelled:false,
          cancelType:null,
          rescheduledTo:null,
          rescheduled:false,
          _isRescheduledInstance:true,
          attendanceLog:log?[log]:[],
          ...overrideCardFields(c,date),
        });
      }
    } else {
      // Legacy or single class — use as-is, strip occurrences to avoid confusion
      result.push({...c,_seriesId:c.id,_virtualId:c.id+"_"+(c.date||""),...(isDeletedEntry((c.dateCancellations||{})[c.date])?{deletedOccurrence:true}:{})});
    }
  }
  return result;
};
// Cards the schedule shows (Agenda, Dashboard, the portal's "Tus clases" / next class): never a deleted date.
const scheduleCards=(cards)=>(cards||[]).filter(c=>!c.deletedOccurrence);

// ---- Release of a reprogrammed, already-given ORIGINAL date (src/schedule/releaseReprogrammedDate.js) ----
// Readings of one student's contractual slots, from the same rows Cobros, the Portal and Agenda use.
const slotReadingsOf=(student,rawClasses,todayDate)=>{
  if(!student) return [];
  const mine=expandClasses((rawClasses||[]).filter(c=>(c.students||[]).includes(student.id)));
  return buildPersonSlotRows(student,mine,todayDate,(student.combos||[]).some(hasSlotMoves)?expandClasses(rawClasses||[]):mine).map(r=>({date:r.date,comboIndex:r.comboIndex,isPaid:r.isPaid,displayPaid:r.displayPaid,isDisplaced:r.isDisplaced,isGiven:r.isGiven,isPaused:r.isPaused,isCancelledClass:r.isCancelledClass}));
};
// True when every slot reads exactly as before: same paid/displayed/given/paused/cancelled state, the released slot
// on its destination. Checked for the final state AND for the half-written one (students saved, class not yet).
const sameSlotReadings=(before,after,date,destination)=>{
  if(before.length!==after.length) return false;
  const key=r=>JSON.stringify([r.isPaid,r.displayPaid,r.isDisplaced,r.isGiven,r.isPaused,r.isCancelledClass]);
  // keyed by combo and date: two combos of the student may share a date
  const expected=new Map(before.map(r=>[r.comboIndex+"|"+(r.date===date?destination:r.date),key(r)]));
  return after.every(r=>expected.get(r.comboIndex+"|"+r.date)===key(r));
};
// Full plan of a release, never written here. ok -> {release, nextStudents, nextClasses, record}.
const planRelease=({classes,students,seriesId,date,todayDate,opId,at})=>{
  const series=(classes||[]).find(c=>c.id===seriesId);
  const release=resolveReleasableDate({series,students,date,todayDate,knownSeriesIds:new Set((classes||[]).map(c=>c.id))});
  if(!release.ok) return release;
  const record={opId,date,destination:release.destination,entry:release.entry,at};
  const nextSeries=applyReleaseToClassRow(series,record);
  const nextClasses=classes.map(c=>c.id===seriesId?nextSeries:c);
  const log=series.attendanceLog||[];
  const nextStudents=students.map(st=>{
    const a=release.affected.find(x=>x.studentId===st.id);
    if(!a) return st;
    return {...st,combos:(st.combos||[]).map((c,i)=>{
      if(i!==a.comboIndex) return c;
      const usedAfter=countAttendedSlots({dates:c.dates.map(d=>d===date?release.destination:d),dc:nextSeries.dateCancellations||{},attendanceLog:log,studentId:st.id});
      return applyReleaseToCombo(c,{opId,date,destination:release.destination,classId:seriesId,at,usedAfter});
    })};
  });
  for(const a of release.affected){
    const before=slotReadingsOf(students.find(s=>s.id===a.studentId),classes,todayDate);
    const st2=nextStudents.find(s=>s.id===a.studentId);
    if(!sameSlotReadings(before,slotReadingsOf(st2,nextClasses,todayDate),date,release.destination)) return {ok:false,reason:"payment-shift"};
    if(!sameSlotReadings(before,slotReadingsOf(st2,classes,todayDate),date,release.destination)) return {ok:false,reason:"payment-shift"};
  }
  return {ok:true,release,nextStudents,nextClasses,record};
};
// The combo renewed from the released date, for ONE student: the same buildRenewalDates rule as Cobros (next class
// days after the previous combo's effective end, on the series' own days), which after the release starts exactly
// on the released date. Never a second renewal: a combo already holding the date, or any later combo of the series.
const buildRenewalAfterRelease=({classes,students,studentId,seriesId,date,todayDate})=>{
  const series=(classes||[]).find(c=>c.id===seriesId);
  const st=(students||[]).find(s=>s.id===studentId);
  if(!series||!st) return {ok:false,reason:"not-applicable"};
  const combos=st.combos||[];
  const rel=[...combos].reverse().find(c=>(c.slotRelocations||[]).some(r=>r&&r.classId===seriesId&&r.from===date));
  if(!rel) return {ok:false,reason:"not-applicable"};
  const ofSeries=c=>c!==rel&&Array.isArray(c.dates)&&c.packType!=="mensual"&&(c.sourceClassId===seriesId||c.sourceClassId===undefined);
  if(combos.some(c=>Array.isArray(c.dates)&&c.dates.includes(date))||combos.some(c=>ofSeries(c)&&c.dates.some(d=>d>=date))) return {ok:false,reason:"already-renewed"};
  const mine=expandClasses(classes.filter(c=>(c.students||[]).includes(studentId)));
  const renewal=buildRenewalDates({combo:rel,dcCandidates:getComboDcCandidates(mine,rel),dowSet:classDowSetFrom(series.days),fallbackDate:todayDate});
  if(!renewal.ok) return renewal;
  if(renewal.dates[0]!==date) return {ok:false,reason:"start-mismatch"};
  // A date of the new combo that already carries a pause or reprogramming of this class would be read as that entry.
  const busy=renewal.dates.find(d=>(series.dateCancellations||{})[d]);
  if(busy) return {ok:false,reason:"renewal-date-busy",blockDate:busy};
  return {ok:true,combo:{id:combos.length+1,total:rel.total,packType:rel.packType||"combo",sourceClassId:seriesId,used:0,paid:false,paidCount:0,date,amount:rel.amount,dates:renewal.dates,payments:[]}};
};
// Whether "Renovar Combo desde esta fecha" may start on (series, date) through a release — the single reading
// Agenda (grey card) and Cobros (renewal buttons) share. kind "releasable": nothing written yet; "class-pending":
// the students part is saved and the class part still has to be applied.
const resolveReleaseCandidate=({classes,students,seriesId,date,todayDate})=>{
  const series=(classes||[]).find(c=>c.id===seriesId);
  if(!series) return {ok:false,reason:"not-applicable"};
  const state=releaseStateOf({series,students,date});
  if(state.state==="class-pending"){
    const sids=(students||[]).filter(st=>(st.combos||[]).some(c=>(c.slotRelocations||[]).some(r=>r&&r.classId===seriesId&&r.from===date))).map(st=>st.id);
    return {ok:true,kind:"class-pending",seriesId,date,destination:state.record.destination,studentIds:sids};
  }
  if(state.state) return {ok:false,reason:state.state};
  const plan=planRelease({classes,students,seriesId,date,todayDate,opId:"preview",at:null});
  if(!plan.ok) return plan;
  const sids=plan.release.affected.map(a=>a.studentId);
  for(const sid of sids){
    const r=buildRenewalAfterRelease({classes:plan.nextClasses,students:plan.nextStudents,studentId:sid,seriesId,date,todayDate});
    if(!r.ok) return r;
  }
  return {ok:true,kind:"releasable",seriesId,date,destination:plan.release.destination,studentIds:sids};
};
// Cobros: the release candidate of a student's LAST class combo, if any (one of its dates, or a pending class part).
const findReleaseCandidateForStudent=({classes,students,studentId,todayDate})=>{
  const st=(students||[]).find(s=>s.id===studentId);
  const last=st&&(st.combos||[]).filter(c=>Array.isArray(c.dates)&&c.packType!=="mensual"&&c.packType!=="individual"&&(c.total||0)>0).slice(-1)[0];
  if(!last) return null;
  for(const r of (last.slotRelocations||[])){
    const cand=r&&resolveReleaseCandidate({classes,students,seriesId:r.classId,date:r.from,todayDate});
    if(cand&&cand.ok&&cand.studentIds.includes(studentId)) return cand;
  }
  for(const series of (classes||[]).filter(c=>(c.students||[]).includes(studentId))){
    const dc=series.dateCancellations||{};
    for(const d of last.dates){
      if(!dc[d]||dc[d].cancelType!=="cancelled_reprog"||!dc[d].rescheduledTo) continue;
      const cand=resolveReleaseCandidate({classes,students,seriesId:series.id,date:d,todayDate});
      if(cand.ok&&cand.studentIds.includes(studentId)) return cand;
    }
  }
  return null;
};

// ---- Fused reprogramming chains (src/schedule/fusedChains.js) ----
// Repair plan plus the same slot readings check as the release: payments, displayed payments, displaced, paused and
// cancelled states never change for any student of the series; only the moved class may change its "given" reading
// (it now reads its own date). `evidence` counts classes with EXPLICIT attendance before/after — never assumed.
const planFusedRepairChecked=({classes,students,seriesId,todayDate})=>{
  const series=(classes||[]).find(c=>c.id===seriesId);
  const plan=planFusedRepair({series,students,todayDate,knownSeriesIds:new Set((classes||[]).map(c=>c.id))});
  if(!plan.ok) return plan;
  const nextSeries=applyFusedRepairToClassRow(series,plan,{opId:"preview",at:null});
  if(nextSeries===series) return {ok:false,reason:"inconsistent"};
  const nextClasses=classes.map(c=>c.id===seriesId?nextSeries:c);
  for(const sid of series.students||[]){
    const st=(students||[]).find(s=>s.id===sid);
    if(!st) continue;
    const before=slotReadingsOf(st,classes,todayDate), after=slotReadingsOf(st,nextClasses,todayDate);
    if(before.length!==after.length) return {ok:false,reason:"payment-shift"};
    for(const b of before){
      const a=after.find(r=>r.date===b.date);
      if(!a||["isPaid","displayPaid","isDisplaced","isPaused","isCancelledClass"].some(k=>a[k]!==b[k])) return {ok:false,reason:"payment-shift"};
      if(a.isGiven!==b.isGiven&&b.date!==plan.move.origin) return {ok:false,reason:"payment-shift"};
    }
  }
  const holders=[...plan.keep.holders,...plan.move.holders];
  const log=series.attendanceLog||[];
  const evidence=[...new Set(holders.map(h=>h.studentId))].map(sid=>{
    const h=holders.find(x=>x.studentId===sid);
    const combo=((students||[]).find(s=>s.id===sid).combos||[])[h.comboIndex];
    return {studentId:sid,
      attendedBefore:countAttendedSlots({dates:combo.dates,dc:series.dateCancellations||{},attendanceLog:log,studentId:sid}),
      attendedAfter:countAttendedSlots({dates:combo.dates,dc:nextSeries.dateCancellations||{},attendanceLog:log,studentId:sid}),
      total:combo.total};
  });
  return {...plan,evidence};
};
// Cobros (Detalles de Pagos): the fused group of one student, if any — {seriesId, plan} where plan may be a refusal.
const findFusedRepairForStudent=({classes,students,studentId,todayDate})=>{
  const knownSeriesIds=new Set((classes||[]).map(c=>c.id));
  for(const series of (classes||[]).filter(c=>(c.students||[]).includes(studentId))){
    const groups=findFusedGroups({series,students,knownSeriesIds});
    if(groups.some(g=>g.slots.some(sl=>sl.holders.some(h=>h.studentId===studentId)))) return {seriesId:series.id,plan:planFusedRepairChecked({classes,students,seriesId:series.id,todayDate})};
  }
  return null;
};

// ---- "Agregar día al combo" (src/schedule/comboDayAddition.js) ----
// Full plan, never written here, with the same slot readings check as the release: for every affected student each
// remaining class keeps exactly its paid/displayed/given/paused/cancelled reading and the new date takes the reading
// of the date it replaces — checked for the final state and for the half-written one (students saved, class not).
// `signature` lets the write re-validate that the latest state still yields the exact preview.
const planComboDayAddition=({classes,students,seriesId,date,todayDate})=>{
  const series=(classes||[]).find(c=>c.id===seriesId);
  const add=resolveComboDayAddition({series,students,date,todayDate,knownSeriesIds:new Set((classes||[]).map(c=>c.id))});
  if(!add.ok) return add;
  const nextStudents=applyAdditionToStudents(students,add,{opId:"preview",at:null});
  const nextSeries=applyAdditionToClassRow(series,{opId:"preview",date,studentIds:add.affected.map(a=>a.studentId),at:null});
  const nextClasses=classes.map(c=>c.id===seriesId?nextSeries:c);
  for(const a of add.affected){
    const before=slotReadingsOf(students.find(s=>s.id===a.studentId),classes,todayDate);
    const st2=nextStudents.find(s=>s.id===a.studentId);
    for(const cls of [nextClasses,classes]){
      if(!sameSlotReadings(before,slotReadingsOf(st2,cls,todayDate),a.removed,date)){
        const lastPaid=before.filter(r=>r.isPaid).map(r=>r.date).sort().slice(-1)[0]||null;
        return {ok:false,reason:"payment-shift",studentId:a.studentId,blockDate:lastPaid};
      }
    }
  }
  return {...add,signature:JSON.stringify({date,addOccurrence:add.addOccurrence,affected:add.affected.map(x=>[x.studentId,x.comboId,x.removed])})};
};

// Cobros renewal buttons: when the student's last combo ends on a releasable reprogrammed date, the renewal goes
// through the App release orchestrator (same rule as Agenda) instead of starting after the original date.
// Returns true when it took over the click.
const renewThroughRelease=(releaseRenewal,studentId,onDone)=>{
  const cand=releaseRenewal&&releaseRenewal.find(studentId);
  if(!cand) return false;
  releaseRenewal.run({seriesId:cand.seriesId,date:cand.date,onlyStudentIds:[studentId]}).then(r=>{
    if(r&&r.status==="completed"){ if(onDone) onDone(); }
    else alert(releaseMessage(r&&r.reason,r));
  });
  return true;
};

function getCombo(s) {
  const combos=s.combos||[];
  // Prefer last combo with total>0 (individual or combo clases)
  const withTotal=combos.filter(x=>x.total>0);
  if(withTotal.length>0) return withTotal[withTotal.length-1];
  // Then mensual (total=null but has payment info)
  const mensual=combos.filter(x=>x.total===null&&(x.paid||x.payDate||x.date)&&x.packType!=="individual");
  if(mensual.length>0) return mensual[mensual.length-1];
  return combos[combos.length-1]||null;
}
// Canonical "which combo of this student belongs to this class" resolver — the same three-layer priority
// EditClassScreen and updateStudentPacks already used inline (kept in sync here so packType/paid reads
// for a class — AttModal, EditClassScreen, Dashboard's reprogAlerts — never invent a second heuristic):
//   1) sourceClassId===classRealId — an explicit link always wins.
//   2) Legacy date heuristic — ONLY among combos with no sourceClassId at all; a combo already linked to
//      another class is never reconsidered here just because a date happens to coincide.
//   3) Legacy fallback — the student's last combo.
// Read-only; never mutates its inputs. Returns null when the student has no combo at all.
function resolveStudentComboForClass(student, classRealId, classDate) {
  const combos=(student&&student.combos)||[];
  if(combos.length===0) return null;
  let combo=combos.find(c=>c.sourceClassId===classRealId);
  if(!combo&&classDate){
    combo=combos.find(c=>c.sourceClassId===undefined&&((c.dates||[]).includes(classDate)||c.date===classDate));
  }
  if(!combo) combo=combos[combos.length-1];
  return combo||null;
}
// "Pagado" initial read for EditClassScreen's read-only mensual display — a modern mensual combo
// (isModernMensual: mensualidades[] is an array) never sets combo.paid; its real payment status
// lives in mensualidades[] (getMensualEstado, the same canonical source Cobros/PagoModal read and
// write), keyed by month. A legacy combo (no mensualidades[] at all — even if it now has a
// configurable cobroDia, see isModernMensual) keeps reading combo.paid unchanged, for backward
// compatibility with existing legacy mensual data. Pure, read-only. Extracted out of
// EditClassScreen's studentPacks useState initializer (rather than left as an inline if/else
// there) purely to keep that initializer's own branching flat — oxlint's rules-of-hooks
// conditional-call check is sensitive to nested if/else-with-declaration shapes inside a useState
// lazy-initializer callback.
function resolveInitialMensualPaidVal(combo,classDate){
  if(isModernMensual(combo)){
    const curMes=(classDate||TODAY_DATE).slice(0,7);
    const mensualidad=getMensualEstado(combo).mensualidades.find(m=>m.mes===curMes);
    return mensualidad?mensualidad.estado==="pagado":false;
  }
  return combo?.paid||false;
}
// combo.total is the contractual economic universe of a Combo — a definitive
// cancellation or a pending/assigned reprogram never reduces it (product rule).
// Kept as its own helper (rather than inlined at the one call site) so a future
// legitimate reduction has one place to live, and every getClaseRem call site
// doesn't need touching.
function getEffectiveTotal(_s, c, _classes=[]) {
  return c?.total||0;
}
// Check if a class date is beyond the active combo (combo done, next unpaid).
// Only the combos of THIS class count (classCombosAt: sourceClassId, or an unambiguous legacy combo); a student whose
// current modality in this class is mensual never makes it grey. scope = {classes, knownSeriesIds}: every class (raw
// rows or cards) used to place legacy combos; without it only this card is known. Pausar (end of package) passes its
// series and ignoreMensual: it only ever moves combo slots, so its grey reading stays combo-only, as before.
function isNextComboPending(cls, students, scope={}) {
  if(cls._isRescheduledInstance) return false;
  const clsStudents=(cls.students||[]).map(id=>students.find(s=>s.id===id)).filter(Boolean);
  if(clsStudents.length===0) return false;
  return clsStudents.some(s=>{
    const combos=classCombosOfCard(s,cls,scope);
    if(combos.length===0) return false;
    const coveredDates=new Set(combos.flatMap(c=>c.dates||[]));
    // If the date is in the combo → not grey
    if(coveredDates.has(cls.date)) return false;
    // A date on the reschedule path of a contracted date (an intermediate step or a paused
    // terminal) is still that contracted slot, already paid — never "Sin pagar".
    const dcs=cls.dateCancellations;
    if(dcs&&combos.some(c=>(c.dates||[]).some(d0=>traceRescheduleHistory(dcs,d0).path.includes(cls.date)))) return false;
    const allDates=combos.flatMap(c=>c.dates||[]).sort();
    const lastDate=allDates[allDates.length-1]||"";
    if(!lastDate) return false;
    // If date is after the last combo date → grey
    if(cls.date>lastDate) return true;
    // If date is between first and last combo date but NOT in combo → grey (gap)
    if(cls.date>allDates[0]&&cls.date<lastDate) return true;
    return false;
  });
}
// The class combos of the card's class that decide it for one student (see isNextComboPending).
function classCombosOfCard(s, cls, scope={}) {
  return classCombosAt({classCombos:getClassEntitlements(s),mensuals:scope.ignoreMensual?[]:getAllMensualEntitlements(s),seriesId:seriesIdOf(cls),studentId:s.id,
    date:cls.date,classes:scope.classes||[cls],knownSeriesIds:scope.knownSeriesIds});
}
// getRem is a thin compatibility wrapper: mensual keeps exclusive priority for any
// existing caller that only understands one combined number (unchanged contract).
// Callers that need class-debt and mensual-debt evaluated independently (Cobros
// alerts) use getClaseRem/getMensualRem/hasAnyDeuda directly — see below.
function getRem(s, classes=[]) {
  const mensual=getMensualRem(s);
  if(mensual!==null) return mensual;
  return getClaseRem(s, classes);
}

// getSlotFulfillmentDate: src/schedule/slotStatus.js
// Shared by getAccountCounters and PagoModal.buildAllDates: a combo with total>0 is
// "closed" once fully paid AND every non-paused slot is RESOLVED — present, ausente_dada,
// or definitively cancelled (owes no makeup) all resolve regardless of time; with no
// explicit attendance/cancellation action recorded, the historical time-based fallback
// (isClassDone) still applies. A slot still owing a makeup (ausente_reprog, or
// cancelled_reprog with no rescheduledTo yet or a future one) never resolves, however
// much time has passed — see getSlotFulfillmentDate.
// The time-based fallback uses the class's own end time (+ margin, isClassDone) — the same rule Realizadas uses
// (createSlotReader.isGiven) — so a combo closes once its last class reads Realizada, never only at midnight.
// A pause already compensated by a resume (its replacement dates are in combo.dates) no longer keeps the combo open;
// an active pause still does, and so does a compensated one whose combo holds fewer live slots than its total.
// opts.slotsOnly: every slot resolved, whatever the payment state (getAccountCounters, renewed combos with debt).
function isComboClosed(c, myClasses, studentId, opts={}) {
  const paidCount=c.paidCount!==undefined?c.paidCount:(c.paid?c.total:0);
  if(!opts.slotsOnly&&!(c.paid&&paidCount>=(c.total||1))) return false;
  // Stage 2.0: each slot is read in its own class (card and attendance), never another class on the same date.
  const nonPausedDates=(c.dates||[]).filter(d=>{
    const cl=slotCardOn(myClasses,c,d);
    return !(cl&&(cl.paused||cl.cancelType==="paused"));
  });
  const pausedDates=(c.dates||[]).filter(d=>{
    const cl=slotCardOn(myClasses,c,d);
    return cl&&(cl.paused||cl.cancelType==="paused");
  });
  // Compensated = the same reading as the Pausada counter (dateCancellations.compensated or combo.resumeOperations).
  const pauseReader=pausedDates.length>0?createSlotReader({classes:myClasses,combo:c,studentId}):null;
  const hasActivePause=pausedDates.some(d=>!pauseReader.status(d).isCompensated);
  const hasPausedDates=hasActivePause||(pausedDates.length>0&&nonPausedDates.length<(c.total||0));
  // Safe class deletion: a paid slot of a deleted date is resolved only once its internal expiry has passed.
  const deletion=(c.dates||[]).some(d=>slotCardOn(myClasses,c,d)?.deletedOccurrence)?comboDeletionOf({cards:myClasses,combo:c,studentId,todayDate:TODAY_DATE}):null;
  const allDone=nonPausedDates.length>0&&nonPausedDates.every(d=>{
    if(deletion&&deletion.deleted.has(d)) return deletion.expired;
    const cl=slotCardOn(myClasses,c,d);
    const fulfillmentDate=getSlotFulfillmentDate(d,cl?.cancelled,cl?.cancelType,cl?.rescheduledTo);
    if(!fulfillmentDate) return false;
    // Definitively cancelled never counts as Realizada (getAccountCounters), but it
    // owes no makeup — the slot is resolved.
    if(cl?.cancelled&&cl?.cancelType==="cancelled") return true;
    const slotCls=slotClassId(myClasses,c,d);
    if(slotCls!==undefined){
      // Stage 2.1: explicit attendance of its own class first, then an advance notice (Ausente – Dada resolves once
      // the class has happened; Ausente – No dada owes a makeup), then the time-based fallback — as before.
      const r=readAttendance({classes:myClasses,classId:slotCls,date:fulfillmentDate,studentId});
      if(r.state==="present"||(r.source==="attendance"&&r.state==="ausente_dada")) return true;
      if(r.state==="ausente_reprog") return false;
      return isClassDone(fulfillmentDate,(cl&&cl.timeEnd)||"23:59");
    }
    const attEntry=myClasses.flatMap(cls=>cls.attendanceLog||[]).find(e=>e.date===fulfillmentDate);
    const wasPresent=attEntry?(attEntry.present||[]).includes(studentId):false;
    const wasAusenteDada=attEntry?(attEntry.ausente_dada||[]).includes(studentId):false;
    const wasAusenteReprog=attEntry?(attEntry.ausente_reprog||[]).includes(studentId):false;
    if(wasPresent||wasAusenteDada) return true;
    if(wasAusenteReprog) return false;
    // No explicit action recorded for this student on fulfillmentDate — the time-based fallback.
    return isClassDone(fulfillmentDate,(cl&&cl.timeEnd)||"23:59");
  });
  return allDone&&!hasPausedDates;
}

// --- COBROS: Combo + Individual consolidation helpers ---
// All pure/no side effects. Three distinct "which combos matter" concepts are kept
// separate on purpose (never merge them into one filter):
//   - getClassEntitlements: every combo/individual regardless of state — used to find
//     "the most recent one" even if closed (renewal, PAGO label).
//   - getCountedClassEntitlements: only what participates in the 4-counter math —
//     literal extraction of the filter getAccountCounters already used inline.
//   - getVisibleClassEntitlements: what's worth showing (a completed-but-not-archived
//     combo stays visible, matching the existing archive rule; an individual drops
//     once paid+realized) — shared by PaymentCard.hasClases and PagoModal's timeline
//     so the summary card and the detail view never disagree on what exists.
function getClassEntitlements(s) {
  return (s.combos||[]).filter(c=>c.total>0||(c.packType&&c.packType!=="mensual"));
}
function getCountedClassEntitlements(s, classes=[]) {
  const myClasses=classes.filter(c=>c.students&&c.students.includes(s.id));
  return (s.combos||[])
    .map((combo,sourceComboIndex)=>({combo,sourceComboIndex}))
    .filter(({combo:c})=>(c.total>0||(c.packType&&c.packType!=="mensual"))&&!isComboClosed(c,myClasses,s.id));
}
function getVisibleClassEntitlements(s, classes=[]) {
  const myClasses=classes.filter(c=>c.students&&c.students.includes(s.id));
  return (s.combos||[])
    .map((combo,sourceComboIndex)=>({combo,sourceComboIndex}))
    .filter(({combo:c})=>{
      if(c.packType==="combo") return !(isComboClosed(c,myClasses,s.id)&&c.archived===true);
      if(c.packType==="individual") return !(c.paid&&isClassDone(c.dates?.[0]||c.date,"23:59"));
      if(c.total===null&&c.date&&c.packType!=="mensual") return myClasses.some(cls=>cls.date===c.date);
      return false;
    });
}

// --- COBROS EXPORT: per-obligation (never aggregated) counters, class-name resolution, and CSV
// row/escaping helpers. All pure. Deliberately does NOT reuse getAccountCounters — it pools every
// non-closed entitlement of a student into ONE aggregate, which is exactly what would mix
// combos/individuals together in a per-row export. "No pagadas"/"Restantes" here are the direct,
// literal definitions requested: classes not yet covered by payments vs. classes not yet given
// (attendance), scoped to THIS combo alone — never the fancier per-date pause/reprogramación
// resolution getAccountCounters does for the live Cobros summary card, which only matters when
// pauses/reprogramaciones are in play and was never part of what was asked to match here.
const getComboExportCounters=(combo)=>{
  const total=combo?.total||0;
  const paidCount=combo?.paidCount!==undefined?combo.paidCount:(combo?.paid?total:0);
  const used=combo?.used||0;
  return {total,noPagadas:Math.max(0,total-paidCount),restantes:Math.max(0,total-used)};
};
// Same string-tolerant id comparison already established for the deactivation feature
// (getBlockingClassNamesForStudent) — sourceClassId and class.id must never fail to match just
// because one side is a string and the other a number.
const resolveComboClassName=(combo,classesList)=>{
  const found=(classesList||[]).find(c=>String(c.id)===String(combo?.sourceClassId));
  return found?found.title:"Clase no identificada";
};
// "YYYY-MM-DD" -> "DD/MM/YYYY". Anything else (missing, malformed) -> "" — never a guessed date.
const formatDateDDMMYYYY=(iso)=>{
  if(!iso||typeof iso!=="string") return "";
  const parts=iso.split("-");
  if(parts.length!==3) return "";
  const [y,m,d]=parts;
  // Each part must be purely numeric (never e.g. "no-es-fecha", whose 3 hyphen-split parts alone
  // would otherwise pass) — checked digit-by-digit, no regex: this repo's extract.mjs tokenizer has
  // no notion of regex-literal syntax, only quotes and comments.
  const isDigits=(s)=>s.length>0&&[...s].every(ch=>ch>="0"&&ch<="9");
  if(!isDigits(y)||!isDigits(m)||!isDigits(d)) return "";
  return d+"/"+m+"/"+y;
};
const COBROS_EXPORT_COLUMNS=["Alumno","Clase","Tipo","Mes correspondiente","Estado","Monto","Fecha de pago","Día de cobro","Cantidad de clases pagadas","Total de clases","No pagadas","Restantes","Forma de pago"];
// One row per mensualidad (pagada, pendiente or mora) — never reads combo.paid (a modern mensual
// combo never sets it; its real state lives exclusively in mensualidades[]), never derives "Mes
// correspondiente" from fechaPago or any class date — only mensualidad.mes, via mesLabel.
const buildMensualModernoExportRows=(student,combo,classesList)=>{
  const claseName=resolveComboClassName(combo,classesList);
  const est=getMensualEstado(combo);
  // Paid → the stored (historical) amount, date and method. Not paid → the vigente amount
  // (getMensualidades already resolves it) and no date/method, even for a voided payment's row.
  // Export horizon = up to the month right after the current one (never later, even if a later month
  // was already paid in advance). That next month: paid → its historical row; not paid →
  // "Pendiente (próximo)" at getMontoVigente, no date/method. Never a fictitious mensualidad.
  const nextMes=mensualAddMonths(TODAY_DATE.slice(0,7),1);
  const rowFor=(m,estado)=>{
    const [yr]=(m.mes||"").split("-");
    const paid=estado==="Pagado";
    return {Alumno:student.name,Clase:claseName,Tipo:"Mensual","Mes correspondiente":yr?mesLabel(m.mes)+" "+yr:"",Estado:estado,Monto:typeof m.monto==="number"?m.monto:0,"Fecha de pago":paid?formatDateDDMMYYYY(m.fechaPago):"","Día de cobro":combo.cobroDia||"","Cantidad de clases pagadas":"","Total de clases":"","No pagadas":"",Restantes:"","Forma de pago":paid?(m.method||""):""};
  };
  const inHorizon=est.mensualidades.filter(m=>m.mes<=nextMes);
  const rows=inHorizon.map(m=>rowFor(m,m.estado==="pagado"?"Pagado":m.mes===nextMes?"Pendiente (próximo)":m.estado==="mora"?"En mora":"Pendiente"));
  if(nextMes>=(combo.date||"").slice(0,7)&&!inHorizon.some(m=>m.mes===nextMes)){
    rows.push(rowFor({mes:nextMes,monto:getMontoVigente(combo,nextMes),fechaPago:null,method:null},"Pendiente (próximo)"));
  }
  return rows;
};
// Legacy mensual (no mensualidades[]): one row, its own real paid/payDate — never promoted to the
// modern per-month shape, never given an invented "Mes correspondiente".
const buildMensualLegacyExportRow=(student,combo,classesList)=>{
  const claseName=resolveComboClassName(combo,classesList);
  const isPaid=combo.paid===true;
  return {Alumno:student.name,Clase:claseName,Tipo:"Mensual","Mes correspondiente":"",Estado:isPaid?"Pagado":"Pendiente",Monto:combo.amount||0,"Fecha de pago":isPaid?formatDateDDMMYYYY(combo.payDate):"","Día de cobro":combo.cobroDia||"","Cantidad de clases pagadas":"","Total de clases":"","No pagadas":"",Restantes:"","Forma de pago":""};
};
// Combo/individual: one row per REAL payments[] transaction (its own monto/fecha/método/qty —
// never combo.amount repeated), plus one Pendiente row only when a positive balance remains
// (combo.amount minus every real payment, never negative). Zero payments falls back to either a
// single Pagado row (a legacy record marked paid with no ledger — the flag is honored, but no
// date/método is invented) or a single Pendiente row for the full amount.
// Safe class deletion: a combo's slots on deleted dates, by payment (the same reader and payment-by-position Cobros uses)
// and whether its paid ones are past their internal expiry. Cheap when the combo has no deleted date.
const deletedSlotCounts=(student,combo,cards)=>{
  const none={unpaid:0,paid:0,expired:false};
  if(!student||!combo||combo.packType==="mensual") return none;
  const mine=(cards||[]).filter(cl=>(cl.students||[]).includes(student.id));
  if(!(combo.dates||[]).some(d=>slotCardOn(mine,combo,d)?.deletedOccurrence)) return none;
  const reader=createSlotReader({classes:mine,combo,studentId:student.id,allClasses:cards});
  const dates=[...(combo.dates||[])];
  const paidCount=combo.paidCount!==undefined?combo.paidCount:(combo.paid?combo.total:0);
  const paymentAt=resolveSlotPayments(dates,combo,paidCount,reader.status);
  let unpaid=0,paid=0;
  dates.forEach((d,i)=>{if(!reader.status(d).isDeleted) return;if(paymentAt(i).isPaid) paid++;else unpaid++;});
  return {unpaid,paid,expired:comboDeletionState({reader,combo,todayDate:TODAY_DATE}).expired};
};
const buildComboExportRows=(student,combo,classesList)=>{
  const claseName=resolveComboClassName(combo,classesList);
  // Stage 2.1: `used` read with due Ausente – Dada notices (= combo.used without them).
  const counters=getComboExportCounters({...combo,used:effectiveComboUsed({combo,studentId:student.id,classes:classesList})});
  // Safe class deletion: unpaid deleted slots are no debt and no longer remaining; paid ones stop remaining once expired.
  const del=deletedSlotCounts(student,combo,classesList);
  const noPagadas=Math.max(0,counters.noPagadas-del.unpaid);
  const restantes=Math.max(0,counters.restantes-del.unpaid-(del.expired?del.paid:0));
  const perClassDeleted=del.unpaid>0&&combo.total>0?Math.round(del.unpaid*(combo.amount||0)/combo.total):0;
  const tipo=combo.packType==="individual"?"Individual":"Combo";
  const baseRow={Alumno:student.name,Clase:claseName,Tipo:tipo,"Mes correspondiente":"","Día de cobro":"","Total de clases":counters.total,"No pagadas":noPagadas,Restantes:restantes};
  const payments=combo.payments||[];
  const rows=payments.map(p=>({...baseRow,Estado:"Pagado",Monto:p.amount||0,"Fecha de pago":formatDateDDMMYYYY(p.date),"Cantidad de clases pagadas":p.qty||0,"Forma de pago":p.method||""}));
  if(payments.length>0){
    const sumPaid=payments.reduce((a,p)=>a+(p.amount||0),0);
    const pendiente=Math.max(0,(combo.amount||0)-sumPaid-perClassDeleted);
    if(pendiente>0) rows.push({...baseRow,Estado:"Pendiente",Monto:pendiente,"Fecha de pago":"","Cantidad de clases pagadas":"","Forma de pago":""});
  } else if(combo.paid===true){
    rows.push({...baseRow,Estado:"Pagado",Monto:combo.amount||0,"Fecha de pago":"","Cantidad de clases pagadas":"","Forma de pago":""});
  } else {
    rows.push({...baseRow,Estado:"Pendiente",Monto:Math.max(0,(combo.amount||0)-perClassDeleted),"Fecha de pago":"","Cantidad de clases pagadas":"","Forma de pago":""});
  }
  return rows;
};
// Class titles for display and for the Individual grouping key: trimmed, inner runs of spaces collapsed;
// the key is also case-insensitive. Accents are kept and nothing is fuzzy-matched. No regex on purpose
// (extract.mjs tokenizer).
const cleanClassTitle=(title)=>typeof title==="string"?title.split(" ").filter(Boolean).join(" "):"";
const classTitleKey=(title)=>cleanClassTitle(title).toLowerCase();
// Individual: one row per Estado per class, not one per payment. Coaches create each Individual session
// as its own class (createNewClass gives every one a new id), reusing the same title, so neither
// sourceClassId nor anything else links a series — only the student + the class title do. Grouping key
// (within ONE student, so two students are never merged):
//  - no sourceClassId → never grouped (legacy objects);
//  - sourceClassId whose class no longer exists, or whose title is empty → grouped only by that id
//    (never by "Clase no identificada");
//  - otherwise → the normalized class title.
// Each group's rows are the SUMS of exactly the per-object rows buildComboExportRows already yields
// (Pagado amounts and Pendiente balances never mixed), its class counters are counted once per object,
// and Tipo carries how many Individual objects (occurrences) the group holds — never derived from payments.
const buildIndividualSummaryRows=(student,combos,classesList)=>{
  const groups=new Map();
  combos.forEach((combo,i)=>{
    const sc=combo.sourceClassId;
    let key="object:"+i, title="";
    if(sc!==undefined&&sc!==null&&sc!==""){
      const cls=(classesList||[]).find(c=>String(c.id)===String(sc));
      const titleKey=cls?classTitleKey(cls.title):"";
      if(titleKey){ key="title:"+titleKey; title=cleanClassTitle(cls.title); }
      else key="class:"+String(sc);
    }
    // The group's visible title is the first valid one, spaces cleaned.
    if(!groups.has(key)) groups.set(key,{objs:[],title});
    groups.get(key).objs.push(combo);
  });
  const sum=(list,f)=>list.reduce((a,x)=>a+(f(x)||0),0);
  const rows=[];
  groups.forEach(({objs,title})=>{
    const perObject=objs.flatMap(c=>buildComboExportRows(student,c,classesList));
    const counters=objs.map(getComboExportCounters);
    const payments=objs.flatMap(c=>c.payments||[]);
    const baseRow={Alumno:student.name,Clase:title||resolveComboClassName(objs[0],classesList),Tipo:"Individual ("+objs.length+")","Mes correspondiente":"","Día de cobro":"","Total de clases":sum(counters,c=>c.total),"No pagadas":sum(counters,c=>c.noPagadas),Restantes:sum(counters,c=>c.restantes)};
    const paidRows=perObject.filter(r=>r.Estado==="Pagado");
    const pendingRows=perObject.filter(r=>r.Estado==="Pendiente");
    if(paidRows.length>0){
      // Last payment date; a single method, or "Varios" when the payments used different ones.
      const payDates=payments.map(p=>p.date).filter(Boolean).sort();
      const methods=[...new Set(payments.map(p=>p.method).filter(Boolean))];
      rows.push({...baseRow,Estado:"Pagado",Monto:sum(paidRows,r=>r.Monto),"Fecha de pago":payDates.length?formatDateDDMMYYYY(payDates[payDates.length-1]):"","Cantidad de clases pagadas":payments.length?sum(payments,p=>p.qty):"","Forma de pago":methods.length>1?"Varios":methods[0]||""});
    }
    if(pendingRows.length>0) rows.push({...baseRow,Estado:"Pendiente",Monto:sum(pendingRows,r=>r.Monto),"Fecha de pago":"","Cantidad de clases pagadas":"","Forma de pago":""});
  });
  return rows;
};
// Mirrors PaymentCard's own "ESTADO MENSUAL" box selection exactly (see its comment: "hasMensual
// cubre moderno... y legacy... cada ruta conserva exactamente su lógica original") — the most
// recent MODERN mensual combo if the student has one, else the most recent LEGACY mensual entry.
// Cobros itself only ever shows one mensual box per student; the export must match, never list
// every mensual combo a student has ever had.
const getVisibleMensualEntitlement=(s)=>{
  const modernMensual=getModernMensualEntitlements(s).slice(-1)[0];
  if(modernMensual) return modernMensual;
  const legacyEntries=getAllMensualEntitlements(s).filter(c=>!isModernMensual(c));
  return legacyEntries[legacyEntries.length-1]||null;
};
// Every export row for one ACTIVE student — exactly the universe of obligations Cobros itself
// currently shows, never s.combos scanned wholesale and never getCombo(s)'s single "most
// representative" pick:
//  - combo/individual: getVisibleClassEntitlements, the SAME function PaymentCard/PagoModal share
//    — a combo stays visible unless closed AND archived; an individual drops once paid AND its
//    class date has passed (even without an archived flag — combo is the only packType that ever
//    gets one); this is what makes "individual pagado y con fecha pasada" correctly disappear here
//    exactly like it does in Cobros, not just when explicitly archived.
//  - mensual: getVisibleMensualEntitlement above — at most one entry, matching the one box Cobros
//    itself renders.
const buildStudentExportRows=(student,classesList)=>{
  const rows=[];
  const visible=getVisibleClassEntitlements(student,classesList).map(({combo})=>combo);
  const individuals=visible.filter(c=>c.packType==="individual");
  let individualsDone=false;
  visible.forEach(combo=>{
    if(combo.packType!=="individual"){ rows.push(...buildComboExportRows(student,combo,classesList)); return; }
    // All Individual summary rows go where the first Individual object sat.
    if(!individualsDone){ rows.push(...buildIndividualSummaryRows(student,individuals,classesList)); individualsDone=true; }
  });
  const mensual=getVisibleMensualEntitlement(student);
  if(mensual){
    if(isModernMensual(mensual)) rows.push(...buildMensualModernoExportRows(student,mensual,classesList));
    else rows.push(buildMensualLegacyExportRow(student,mensual,classesList));
  }
  return rows;
};
// The ONE source of the INFORME DE COBRO: both the in-app report screen and the .xlsx consume these
// rows (keyed by COBROS_EXPORT_COLUMNS). _studentId is internal grouping metadata only — it is not a
// column, never rendered, never written to the file.
const buildCobrosExportRows=(students,classesList)=>
  filterActiveStudents(students).flatMap(s=>buildStudentExportRows(s,classesList).map(r=>({...r,_studentId:s.id})));
// Consecutive rows of the same student (by id, never by name — two students can share a name) form
// one group; buildCobrosExportRows already emits each student's rows together.
const groupCobrosReportRows=(rows)=>{
  const groups=[];
  rows.forEach(r=>{
    const g=groups[groups.length-1];
    if(g&&String(g.studentId)===String(r._studentId)) g.rows.push(r);
    else groups.push({studentId:r._studentId,name:r.Alumno,rows:[r]});
  });
  return groups;
};
// Any mensual-shaped entry (moderno o legacy) — decides whether to show ANY mensual box at all.
// getModernMensualEntitlements narrows to the modern shape (isModernMensual) that
// getMensualEstado/getMensualRem operate on; legacy — including a legacy combo that has since
// gained a configurable cobroDia but still has no mensualidades[] — stays handled by its own
// existing PaymentCard branch, untouched.
function getAllMensualEntitlements(s) {
  return (s.combos||[]).filter(c=>
    c.packType==="mensual"||
    (c.total===null&&(c.paid||c.payDate||c.date)&&c.packType!=="individual"&&c.packType!=="combo")
  );
}
function getModernMensualEntitlements(s) {
  return (s.combos||[]).filter(c=>isModernMensual(c));
}
// getRem split in two — same math as before, exposed independently so class-debt and
// mensual-debt can be evaluated without one hiding the other (hasAnyDeuda below).
// getRem() itself stays a thin wrapper preserving today's exact single-number contract.
function getMensualRem(s) {
  const mensualCombos=getModernMensualEntitlements(s);
  if(mensualCombos.length===0) return null;
  const lastM=mensualCombos[mensualCombos.length-1];
  const est=getMensualEstado(lastM);
  if(est.mora>0) return -est.mora;
  if(est.pendiente>0) return est.pendiente;
  return 0;
}
function getClaseRem(s, classes=[]) {
  const combos=s.combos||[];
  const classCombos=combos.filter(x=>{
    if(x.total>0) return true;
    if(x.packType==="individual"||x.packType==="combo") return true;
    if(x.total===null&&x.date&&x.packType!=="mensual"&&!x.payDate) return true;
    return false;
  });
  if(classCombos.length===0) return null;
  let totalUnpaid=0;
  let totalPorDar=0;
  let anyActive=false;
  classCombos.forEach(c=>{
    const effectiveTotal=c.total>0?getEffectiveTotal(s,c,classes):(c.total||1);
    const paidCount=c.paidCount!==undefined?c.paidCount:(c.paid?effectiveTotal:0);
    const unpaid=Math.max(0,effectiveTotal-paidCount);
    const studentClasses=classes.filter(cls=>cls.students&&cls.students.includes(s.id));
    // "Por dar" is the contractual remainder of what is paid: paidCount minus the slots
    // actually delivered. Delivery is decided by the SAME per-slot rule Cobros'
    // Realizadas uses (resolveContractSlotStatus + resolveSlotGiven, terminal-aware):
    // a paused, undelivered slot stays remaining, a reprogramación is delivered once
    // (on its fulfillment date), a definitive Combo cancellation consumes the slot.
    const reader=createSlotReader({classes:studentClasses,combo:c,studentId:s.id,allClasses:classes});
    const pastGiven=(c.dates||[c.date]).filter(d=>!!d&&reader.isGiven(d)).length;
    const effectiveUsed=Math.max(c.used||0,pastGiven);
    const porDar=Math.max(0,paidCount-effectiveUsed);
    const lastDate=c.dates&&c.dates.length>0?c.dates[c.dates.length-1]:"";
    const cycleOpen=!(porDar===0&&unpaid===0&&lastDate&&lastDate<TODAY_DATE);
    if(cycleOpen) anyActive=true;
    totalUnpaid+=unpaid;
    totalPorDar+=porDar;
  });
  if(!anyActive){
    if(classCombos.length>0) return 0;
    return null;
  }
  if(totalUnpaid>0) return -totalUnpaid;
  return totalPorDar;
}
// Combo/Individual debt and Mensual debt are independent domains — neither may hide
// the other. Used by consumers that need the real OR (Dashboard alerts, mora filter).
function hasAnyDeuda(s, classes=[]) {
  const clase=getClaseRem(s,classes), mensual=getMensualRem(s);
  return (clase!==null&&clase<0)||(mensual!==null&&mensual<0);
}
// Safe row -> s.combos index resolution for multi-obligation targeting (e.g. "Marcar
// pagada" on one Individual row). Never trusts combo.id alone (it can collide after
// deletions: id = s.combos.length+1). Layered, fails closed on ambiguity:
//  1) sourceClassId, only if it identifies exactly one combo.
//  2) sourceComboIndex (the row's captured position in s.combos at build time),
//     validated against the row's own packType+date at resolution time — protects
//     against s.combos having been reordered/spliced between render and click.
//  3) legacy fallback: comboId + packType + date membership, only if unique.
//  4) still ambiguous -> -1, caller must no-op rather than guess.
function resolveComboIndex(combos, row) {
  if(row.sourceClassId!==undefined){
    const matches=combos.map((c,i)=>({c,i})).filter(({c})=>c.sourceClassId===row.sourceClassId);
    if(matches.length===1) return matches[0].i;
  }
  if(row.sourceComboIndex!==undefined&&combos[row.sourceComboIndex]){
    const c=combos[row.sourceComboIndex];
    const rowDates=c.dates||(c.date?[c.date]:[]);
    if(c.packType===row.packType&&rowDates.includes(row.date)) return row.sourceComboIndex;
  }
  const legacy=combos.map((c,i)=>({c,i})).filter(({c})=>
    c.id===row.comboId&&c.packType===row.packType&&
    (c.dates||(c.date?[c.date]:[])).includes(row.date)
  );
  if(legacy.length===1) return legacy[0].i;
  return -1;
}

// Shared per-date account counters for a student's active class combos (individual/combo).
// Not applicable to mensual (returns all-zero, mensual has its own separate UI/logic).
// opts.closedVisibleFallback (Detalles de Pagos only): when the student has no open combo/individual, count the closed
// ones the list still shows (completed, not archived) — the same set its rows come from — instead of nothing.
function getAccountCounters(s, classes=[], opts={}) {
  const myClasses=classes.filter(c=>c.students&&c.students.includes(s.id));
  const countedEntitlements=getCountedClassEntitlements(s, classes);
  const activeCombosForCount=(opts&&opts.closedVisibleFallback&&countedEntitlements.length===0)?getVisibleClassEntitlements(s, classes):countedEntitlements;
  // Renewal: a combo whose every slot is resolved (isComboClosed slotsOnly — only its payment is missing) and that a
  // LATER combo of the same class renewed is finished history: it keeps only its debt (No pagadas); Pagadas,
  // Realizadas, Restantes, the other counters and the progress bar read the new combo. Never assumed when the class of
  // either combo is unknown. A fully paid finished combo is already closed and not counted at all.
  const comboClassKey=(c)=>{const id=slotClassId(myClasses,c,(c.dates||[])[0]||c.date);return id===undefined||id===null?null:String(id);};
  const priorDebtOnly=new Set(activeCombosForCount.filter(({combo:c,sourceComboIndex:i})=>{
    if(c.packType!=="combo") return false;
    const key=comboClassKey(c);
    if(key===null) return false;
    const renewed=(s.combos||[]).slice(i+1).some(n=>n&&n.packType==="combo"&&comboClassKey(n)===key);
    return renewed&&isComboClosed(c,myClasses,s.id,{slotsOnly:true});
  }).map(({sourceComboIndex})=>sourceComboIndex));
  const allDatesRaw=activeCombosForCount.flatMap(({combo:c,sourceComboIndex})=>{
    let dates=[...(c.dates||[])];
    const paidCount=c.paidCount!==undefined?c.paidCount:(c.paid?c.total:0);
    // Dynamic extension for paused dates
    // Stage 2.0 follow-up: the pause flag of THIS combo's class on each date (never another class on the same date).
    const _pi2=dates.map(d=>{const cl=slotCardOn(myClasses,c,d);return{date:d,paused:!!(cl&&(cl.paused||cl.cancelType==="paused"))};});
    const _pC2=_pi2.filter(x=>x.paused).length;
    const _npC2=_pi2.filter(x=>!x.paused).length;
    const _fpi2=_pi2.findIndex(x=>x.paused);const _afp2=_fpi2>=0&&_pi2.slice(_fpi2).every(x=>x.paused);
    const _ae2=dates.length>=(c.total||8)+_pC2;
    if(_pC2>0&&_npC2>0&&!_afp2&&!_ae2){
      const _ld2=dates[dates.length-1];
      const _pc2=c.sourceClassId!==undefined?myClasses.find(cl=>String(cl._seriesId!==undefined?cl._seriesId:cl.id)===String(c.sourceClassId)):myClasses.find(cl=>(cl.occurrences||[]).some(od=>dates.includes(od)));
      if(_pc2&&_pc2.occurrences){
        const _ex2=_pc2.occurrences.filter(d=>d>_ld2&&!dates.includes(d)).slice(0,_pC2);
        dates=[...dates,..._ex2];
      }
    }
    // Paid-status assignment (incl. the economic budget of definitively-cancelled slots:
    // a cancellation doesn't erase the payment obligation, first-cancelled-first-paid) lives
    // in resolveSlotPayments. Every slot is read through the shared terminal-aware interpretation (the same
    // one PagoModal.buildAllDates uses): a chain ending on a paused date counts as
    // paused here too, never as a pending reprogramación.
    const reader=createSlotReader({classes:myClasses,combo:c,studentId:s.id,allClasses:classes});
    const slotFor=reader.status;
    const paymentAt=resolveSlotPayments(dates,c,paidCount,slotFor);
    // Safe class deletion: slots of deleted dates (a paid one stays as a class in favour until its internal expiry).
    const deletion=dates.some(d=>slotFor(d).isDeleted)?comboDeletionState({reader,combo:c,todayDate:TODAY_DATE}):null;
    return dates.map((d,idx)=>{
      const slot=slotFor(d);
      const {isCancelled,isReprogWithDate,isReprogNoDate,isPaused}=slot;
      const timeEnd=reader.timeEndFor(d);
      const {isPaid,isDisplaced}=paymentAt(idx);
      const isDone=isClassDone(d,timeEnd);
      // Fulfillment (isGiven) is evaluated on the effective date — rescheduledTo for a
      // reprogrammed slot, the original date otherwise — never on both, so a slot always
      // contributes 0 or 1 to realizadas, never 2. A definitively-cancelled Combo slot is
      // billed and consumed like a given one (Individual is deliberately not extended).
      const isGiven=reader.isGiven(d);
      return {date:d,isPaid,isGiven,isPast:isDone,isCancelled,isReprogWithDate,isReprogNoDate,isPaused,isCompensated:slot.isCompensated,isDisplaced,isDeleted:!!slot.isDeleted,deletedExpired:!!(deletion&&deletion.expired),packType:c.packType,sourceComboIndex,priorDebtOnly:priorDebtOnly.has(sourceComboIndex),comboId:c.id,sourceClassId:c.sourceClassId,terminalDate:slot.terminalDate,reschedulePath:slot.reschedulePath,terminalStatus:slot.terminalStatus};
    });
  });
  // Dedup by (sourceComboIndex + date), NOT date alone: two distinct obligations
  // (e.g. a Combo class and an Individual class) can legitimately land on the same
  // date and must both survive. This only collapses a genuine duplicate date within
  // the SAME obligation's own dates[] array.
  const seenKeys=new Set();
  const allDates=allDatesRaw.filter(d=>{
    const key=d.sourceComboIndex+"|"+d.date;
    if(seenKeys.has(key)) return false;
    seenKeys.add(key);
    return true;
  });
  // A definitively-cancelled Combo slot keeps its economic obligation (still Pagada or
  // No Pagada, see isPaid above) AND counts toward Realizadas (see isGiven above) — a
  // cancellation is billed and consumes the slot exactly like a given class. Individual
  // is deliberately NOT extended (cancellation isn't a normal Individual flow) — its
  // cancelled slots keep the prior behavior of never appearing in either counter, and
  // never counting as given.
  // Safe class deletion: an unpaid slot of a deleted date is never debt.
  // Renewal: the debt of a renewed, finished combo stays in No pagadas; every other figure reads `current` only.
  const noPagadas=allDates.filter(d=>!d.isPaid&&!d.isDisplaced&&!d.isDeleted&&(!d.isCancelled||d.packType==="combo")).length;
  const current=allDates.filter(d=>!d.priorDebtOnly);
  const pagadas=current.filter(d=>d.isPaid&&(!d.isCancelled||d.packType==="combo")).length;
  const realizadas=current.filter(d=>d.isGiven&&!d.isPaused).length;
  const canceladas=current.filter(d=>d.isCancelled).length;
  const reprogramadas=current.filter(d=>d.isReprogWithDate).length;
  const aReprogramar=current.filter(d=>d.isReprogNoDate&&!d.isDeleted).length;
  // "Pausada" is the ACTIVE pause: a pause already compensated by a resume stays visible as
  // history in the lists but no longer counts here.
  const pausadas=current.filter(d=>d.isPaused&&!d.isCompensated).length;
  // The same active pauses attributed to the class series that owns each contractual slot
  // (combo.sourceClassId), for consumers that list one entry per series (Dashboard alert).
  const pausadasBySource={};
  current.forEach(d=>{if(d.isPaused&&!d.isCompensated){const k=String(d.sourceClassId);pausadasBySource[k]=(pausadasBySource[k]||0)+1;}});
  const currentCombos=activeCombosForCount.filter(({sourceComboIndex})=>!priorDebtOnly.has(sourceComboIndex));
  const totalEntitlement=currentCombos.reduce((sum,{combo:c})=>sum+(c.total||0),0);
  // Restantes represents ONLY Combo entitlement — an Individual (any state: programada,
  // realizada, pagada o no) never contributes, by construction (scoped to packType==="combo").
  const totalEntitlementCombo=currentCombos.filter(({combo:c})=>c.packType==="combo").reduce((sum,{combo:c})=>sum+(c.total||0),0);
  // realizadasCombo already includes definitively-cancelled Combo slots (isGiven=true
  // for those) — restantes must NOT subtract canceladasCombo separately, or a cancelled
  // slot would be discounted twice (once as "cancelled", once as "realized").
  const realizadasCombo=current.filter(d=>d.isGiven&&!d.isPaused&&d.packType==="combo").length;
  // Safe class deletion: an unpaid slot of a deleted date, or a paid one past its internal expiry, is no longer remaining.
  const deletedOutCombo=current.filter(d=>d.packType==="combo"&&d.isDeleted&&(!d.isPaid||d.deletedExpired)).length;
  const restantes=Math.max(0,totalEntitlementCombo-realizadasCombo-deletedOutCombo);
  return {noPagadas,pagadas,realizadas,restantes,canceladas,reprogramadas,aReprogramar,pausadas,pausadasBySource,totalEntitlement,totalEntitlementCombo,realizadasCombo};
}

// Class-row update for a "_resuming" write (manual Reanudar and the durable planned resume),
// kept pure so it can be verified in isolation. Never mutates its inputs.
// - Non-compensated paused entries on/after the resume date go back to Programada (deleted).
//   A compensated entry is history and is never deleted.
// - The paused terminals this exact operation replaced are marked compensated, and
//   compensatedBy is only ever set from a real operation id: an entry that is already
//   compensated is left as it is (a missing compensatedBy may be back-filled from a real id,
//   an existing one is never replaced, and null never overwrites it).
// - New occurrence dates are added once (replaying an operation never duplicates them).
// - A pending plannedResume is marked completed.
const applyResumeToClassRow=({c,cd,realId,editDate,dc,occ,plannedResume})=>{
  const nextDc={...dc};
  Object.keys(nextDc).forEach(d=>{if(d>=editDate&&nextDc[d]?.cancelType==="paused"&&!nextDc[d].compensated) delete nextDc[d];});
  (cd._compensatedPausedDates||[]).forEach(d=>{
    const e=nextDc[d];
    if(!e||e.cancelType!=="paused") return;
    if(e.compensated){
      if(!e.compensatedBy&&cd._resumeOperationId) nextDc[d]={...e,compensatedBy:cd._resumeOperationId};
      return;
    }
    nextDc[d]={...e,compensated:true,compensatedBy:cd._resumeOperationId||null};
  });
  const nextOcc=[...occ];
  (cd._newOccurrenceDates||[]).forEach(d=>{if(!nextOcc.includes(d))nextOcc.push(d);});
  if(cd._newOccurrenceDates&&cd._newOccurrenceDates.length>0) nextOcc.sort();
  const nextPlanned=plannedResume&&!plannedResume.completed?{...plannedResume,completed:true}:plannedResume;
  // Safe class deletion: a date a resume adds to an already deleted series is deleted too (never reappears).
  const finalDc=markAddedDatesDeleted(c,nextDc,cd._newOccurrenceDates||[]);
  const {cancelled:_c,cancelType:_ct,rescheduledTo:_rt,date:_d,_virtualId:_v,_seriesId:_s,_isRescheduledInstance:_ri,attendanceLog:_al,applyToAll:_aa,paused:_p,_resuming:_re,dateCancellations:_dc2,_compensatedPausedDates:_cpd,_resumeOperationId:_roid,_newOccurrenceDates:_nod,_plannedResumeDate:_prdate,...rest}=cd;
  return {...c,...withoutCardOverride(rest,cd),id:realId,dateCancellations:finalDc,occurrences:nextOcc,plannedResume:nextPlanned};
};

// One contractual slot as a group: the single numbered row (original date) followed by one
// indented "↳" sub-row per reschedule step (historyRows, depth>=1). Shared by Cobros and
// Familias/portal so both show the same history. Sub-rows carry no number and are never
// economic rows; the separator is drawn once, after the whole group.
// Payment-side badge of a slot row: Pagada wins over Pausada, and an unpaid, unpaused slot is
// Pendiente. Pagada + Pausada are independent dimensions. `isPaid` here is the DISPLAY status
// (displayPaid): a historical paused date already replaced by a resume still reads Pagada.
const slotPaymentBadge=({isPaid,isPaused},compact)=>isPaid
  ?{bg:"#E8F5E9",color:"#2E7D32",label:compact?"Pagada":"✓ Pagada"}
  :isPaused?{bg:"#FFF3E0",color:"#E65100",label:compact?"Pausada":"⏸ Pausada"}
  :{bg:"#FFEBEE",color:"#C62828",label:"Pendiente"};
const SLOT_BADGES={
  // Reprogramada uses the app's existing orange (the same tokens as Pausada) — owner decision, BUG-COBROS-02.
  reprogrammed:{bg:"#FFF3E0",color:"#E65100",icon:"🔄 ",text:"Reprogramada"},
  paused:{bg:"#FFF3E0",color:"#E65100",icon:"⏸ ",text:"Pausada"},
  done:{bg:"#E8F5E9",color:"#2E7D32",icon:"✓ ",text:"Realizada"},
  scheduled:{bg:"#FFF8E1",color:"#F57F17",icon:"",text:"Programada"},
  cancelled:{bg:"#FFF0F0",color:"#C62828",icon:"⛔ ",text:"Cancelada"},
  pending:{bg:"#E3F2FD",color:"#1565C0",icon:"🕐 ",text:"A Reprogramar"},
};
function SlotGroup({number,item,dateText,dateTag,circle,left,right,paidNow,fmt,borderColor,dateColor,compact,showFinalState=false}) {
  const subRows=(item.historyRows||[]).filter(h=>h.depth>0);
  const groupPaused=!!item.isPaused;
  // One badge per date of a reschedule chain (BUG-COBROS-02): the original row of a rescheduled
  // slot is never its terminal, so it shows only "Reprogramada" (presentation only).
  const rescheduled=(item.historyRows||[]).length>1;
  const mainBadges=slotRowBadges({rescheduled,isTerminal:!rescheduled,status:null,paid:false});
  // `hidden`: an invisible pill of the same size keeps a hidden payment badge's column, so a lone
  // "Reprogramada" stays in the class-state column (next to "Realizada"), not under "Pagada".
  const pill=(bg,color,label,key,hidden=false)=><span key={key} aria-hidden={hidden||undefined} style={{fontSize:10,padding:"3px 8px",borderRadius:20,background:bg,color:color,fontWeight:700,flexShrink:0,visibility:hidden?"hidden":undefined}}>{label}</span>;
  return (
    <div data-slot-group={number} style={{padding:"8px 0",borderBottom:"1px solid "+borderColor}}>
      <div data-slot-row="main" style={{display:"flex",alignItems:"center",gap:8}}>
        <div style={{width:circle.size,height:circle.size,borderRadius:"50%",background:circle.bg,border:"2px solid "+circle.border,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
          <span data-slot-number="" style={{fontSize:circle.numSize,fontWeight:800,color:circle.color}}>{number}</span>
        </div>
        <div style={{flex:1,minWidth:0}}>
          <div style={{fontSize:13,fontWeight:600,color:dateColor}}>{dateText}{dateTag}</div>
        </div>
        {mainBadges.state&&pill(left.bg,left.color,left.label,"l")}
        {pill(right.bg,right.color,right.label,"r",!mainBadges.payment)}
      </div>
      {subRows.map(h=>{
        const b=SLOT_BADGES[h.status]||SLOT_BADGES.pending;
        const txt=groupPaused?"#E65100":h.status==="cancelled"?"#C62828":h.status==="pending"?"#1565C0":"#2E7D32";
        const paid=h.isPaid||paidNow;
        const rb=slotPaymentBadge({isPaid:paid,isPaused:h.status==="paused"},compact);
        const rBg=rb.bg,rCol=rb.color,rLabel=rb.label;
        const shown=slotRowBadges({rescheduled,isTerminal:h.isTerminal,status:h.status,paid,showFinalState});
        return (
          <div key={h.depth} data-slot-history={h.depth} style={{display:"flex",alignItems:"center",flexWrap:"wrap",gap:"4px 8px",marginTop:6,marginLeft:(compact?34:36)+(h.depth-1)*12,paddingLeft:10,borderLeft:"2px solid "+(groupPaused?"#FFCC80":"#A5D6A7"),minWidth:0}}>
            <div style={{flex:"1 1 120px",minWidth:0,fontSize:12,fontWeight:600,color:txt,textAlign:"left"}}>↳ {fmt(h.date)}</div>
            <div style={{display:"flex",gap:8,marginLeft:"auto",flexShrink:0}}>
              {shown.state&&pill(b.bg,b.color,(compact?"":b.icon)+b.text,"b")}
              {pill(rBg,rCol,rLabel,"p",!shown.payment)}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function IziLogoBlack({ height=34 }) {
  return (
    <img src="data:image/png;base64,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" alt="izicoach" style={{height:height,objectFit:"contain"}}/>
  );
}

function WhiteCard({ children, style, onClick }) {
  return <div onClick={onClick} style={{background:C.white,borderRadius:16,padding:"14px 16px",boxShadow:"0 2px 12px rgba(44,94,247,0.08)",border:"1px solid rgba(44,94,247,0.06)",marginBottom:10,...style}}>{children}</div>;
}

function PullRefresh({ onRefresh, children, style }) {
  const [pulling,setPulling]=useState(false);
  const [pullY,setPullY]=useState(0);
  const [refreshing,setRefreshing]=useState(false);
  const startY=useRef(0);
  const scrollRef=useRef(null);
  const threshold=60;
  const onTouchStart=(e)=>{if(scrollRef.current&&scrollRef.current.scrollTop===0){startY.current=e.touches[0].clientY;setPulling(true);}};
  const onTouchMove=(e)=>{if(!pulling) return;const dy=e.touches[0].clientY-startY.current;if(dy>0&&scrollRef.current&&scrollRef.current.scrollTop===0){setPullY(Math.min(dy*0.4,80));e.preventDefault();}else{setPulling(false);setPullY(0);}};
  const onTouchEnd=async()=>{if(pullY>=threshold&&!refreshing){setRefreshing(true);setPullY(threshold);try{await onRefresh();}catch{}setTimeout(()=>{setRefreshing(false);setPullY(0);setPulling(false);},600);}else{setPullY(0);setPulling(false);}};
  return (
    <div ref={scrollRef} onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} style={{...style,position:"relative"}}>
      {pullY>0&&(
        <div style={{display:"flex",alignItems:"center",justifyContent:"center",height:pullY,transition:refreshing?"none":"height 0.2s",overflow:"hidden"}}>
          <div style={{fontSize:12,fontWeight:700,color:C.blue2,display:"flex",alignItems:"center",gap:6}}>
            {refreshing?(
              <><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={C.blue2} strokeWidth="2.5" strokeLinecap="round" style={{animation:"spin 0.8s linear infinite"}}><path d="M21 12a9 9 0 11-6.2-8.6"/></svg> Actualizando...</>
            ):pullY>=threshold?(
              <><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={C.blue2} strokeWidth="2.5" strokeLinecap="round"><polyline points="18 15 12 9 6 15"/></svg> Soltar para actualizar</>
            ):(
              <><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={C.mutedDark} strokeWidth="2.5" strokeLinecap="round"><polyline points="6 9 12 15 18 9"/></svg> Tirar para actualizar</>
            )}
          </div>
        </div>
      )}
      {children}
      <style>{`@keyframes spin{from{transform:rotate(0)}to{transform:rotate(360deg)}}`}</style>
    </div>
  );
}

function NavBar({ tabs, active, onSelect, zIdx=0, badges={} }) {
  const ICONS = {
    dashboard:(c)=>(<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 9.5L12 3l9 6.5V20a1 1 0 01-1 1H4a1 1 0 01-1-1V9.5z"/><path d="M9 21V12h6v9"/></svg>),
    students:(c)=>(<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="8" cy="8" r="3.5"/><path d="M2 20c0-3.5 2.7-6 6-6s6 2.5 6 6"/><circle cx="17" cy="8" r="3"/><path d="M22 20c0-3-2-5-5-5"/></svg>),
    agenda:(c)=>(<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="17" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>),
    chat:(c)=>(<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg>),
    finances:(c)=>(<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="6" width="20" height="14" rx="2"/><path d="M2 10h20"/><circle cx="12" cy="15" r="2"/></svg>),
    cobros:(c)=>(<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="6" width="20" height="14" rx="2"/><path d="M2 10h20"/><circle cx="12" cy="15" r="2"/></svg>),
    finanzas:(c)=>(<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>),
  };
  return (
    <div style={{display:"flex",borderTop:"1px solid rgba(44,94,247,0.07)",background:C.white,boxSizing:"border-box",height:"calc(var(--nav-h) + var(--safe-bottom))",paddingBottom:"var(--safe-bottom)",position:"fixed",bottom:0,left:0,right:0,zIndex:Math.max(zIdx,100),boxShadow:"0 -2px 16px rgba(44,94,247,0.06)"}}>
      {tabs.map(t=>{
        const isActive=active===t.id; const col=isActive?C.blue2:"#9BACCB";
        const badge=badges[t.id]||0;
        return (
          <button key={t.id} onClick={()=>onSelect(t.id)} style={{flex:1,background:"none",border:"none",cursor:"pointer",display:"flex",flexDirection:"column",alignItems:"center",gap:3,padding:"8px 0 6px",position:"relative"}}>
            {isActive&&<div style={{position:"absolute",top:0,left:"50%",transform:"translateX(-50%)",width:28,height:3,borderRadius:"0 0 4px 4px",background:C.blue2}}></div>}
            <div style={{width:38,height:38,borderRadius:12,background:isActive?"linear-gradient(135deg,"+C.blueL+",#D0E4FF)":"transparent",display:"flex",alignItems:"center",justifyContent:"center",transition:"all 0.15s",position:"relative"}}>
              {ICONS[t.id]?ICONS[t.id](col):<span style={{fontSize:20,color:col}}>{t.icon}</span>}
              {badge>0&&<div style={{position:"absolute",top:-2,right:-2,background:"#FF4757",borderRadius:"50%",minWidth:16,height:16,fontSize:9,fontWeight:800,color:"#fff",display:"flex",alignItems:"center",justifyContent:"center",border:"2px solid #fff",padding:"0 2px"}}>{badge>9?"9+":badge}</div>}
            </div>
            <span style={{fontSize:10,color:col,fontWeight:isActive?700:500,letterSpacing:0.1}}>{t.label}</span>
          </button>
        );
      })}
    </div>
  );
}

function TopBar({ onExit, onConfig }) {
  return (
    <div style={{background:"#000000",padding:"calc(12px + var(--safe-top)) 16px 12px",display:"flex",alignItems:"center",flexShrink:0}}>
      <div style={{flex:1,display:"flex",alignItems:"center",justifyContent:"flex-start"}}><IziLogoBlack height={44}/></div>
      <button onClick={onConfig} style={{background:"none",border:"none",cursor:"pointer",padding:"6px",display:"flex"}}>
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>
      </button>
      <button onClick={onExit} style={{background:"none",border:"none",cursor:"pointer",padding:"6px",display:"flex"}}>
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
      </button>
    </div>
  );
}

// Light-background version of the onboarding design system, for the package/court creation forms
// (ConfigScreen → Canchas/Paquetes and NewPackageModal). Scoped to .izi-cfg so nothing else changes.
const CFG_CSS=`.izi-cfg input::placeholder{color:rgba(13,27,75,0.45);opacity:1;font-size:14px;letter-spacing:0.3px}.izi-cfg input:focus::placeholder{color:transparent}.izi-cfg input:focus{border-color:#1A3DB5!important;box-shadow:0 0 0 3px rgba(26,61,181,0.15)}.izi-cfg .cfg-err,.izi-cfg .cfg-err:focus,.izi-cfg .cfg-err-wrap input,.izi-cfg .cfg-err-wrap input:focus{border-color:#E53935!important;box-shadow:0 0 0 3px rgba(229,57,53,0.18)}`;
const cfgFieldS={width:"100%",height:52,padding:"0 16px",borderRadius:14,border:"1.5px solid rgba(26,61,181,0.18)",fontSize:16,boxSizing:"border-box",background:"#F5F7FF",color:C.text,outline:"none"};
const cfgLabelS={fontSize:12,color:C.mutedDark,fontWeight:700,display:"block",marginBottom:8,letterSpacing:0.5,textAlign:"center",textTransform:"uppercase"};
const cfgOptS=on=>({border:"1.5px solid "+(on?"#65CE5A":"rgba(26,61,181,0.18)"),background:on?"#65CE5A":C.white,color:on?C.white:C.text,cursor:"pointer",fontWeight:on?700:500,boxShadow:on?"0 2px 8px rgba(101,206,90,0.35)":"none"});
const cfgBtnS={flex:1,height:52,borderRadius:14,cursor:"pointer",fontSize:15,fontWeight:800};
const cfgCancelS={...cfgBtnS,border:"1.5px solid "+C.border,background:C.white,color:C.mutedDark,fontWeight:700};
const cfgSaveS={...cfgBtnS,border:"none",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",color:C.white};
function CfgFieldErr({ id, text }) {
  return (
    <div id={id} role="alert" style={{display:"flex",alignItems:"center",gap:8,marginTop:8,background:"#FFEBEE",color:"#C62828",border:"1px solid #FFCDD2",borderRadius:10,padding:"9px 12px",fontSize:13,fontWeight:700,textAlign:"left"}}>
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#C62828" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{flexShrink:0}}><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>
      {text}
    </div>
  );
}

// Package creation form shared by ConfigScreen → Paquetes and NewPackageModal, with the same rules as
// OnboardingFlow's "Tus Paquetes": nothing preselected or prefilled; validation in form order
// name → type → combo qty (isValidComboQty) → price, one inline error at a time with focus on it.
// Builds the same package object both callers saved before; persistence stays with the caller (onSave).
function PackageForm({ onSave, onCancel, currency }) {
  const [pName,setPName]=useState("");
  const [pType,setPType]=useState("");
  const [pQty,setPQty]=useState("");
  const [pPrice,setPPrice]=useState("");
  const [err,setErr]=useState(null); // "name" | "type" | "qty" | "price" — display only
  const nameRef=useRef(null); const typeRef=useRef(null); const qtyRef=useRef(null); const priceRef=useRef(null);
  useEffect(()=>{
    const el=err==="name"?nameRef.current
      :err==="type"?typeRef.current?.querySelector("button")
      :err==="qty"?qtyRef.current
      :err==="price"?priceRef.current?.querySelector("input")
      :null;
    if(el){el.focus();if(el.scrollIntoView)el.scrollIntoView({block:"center",behavior:"smooth"});}
  },[err]);
  const clearErr=k=>setErr(x=>x===k?null:x);
  const save=()=>{
    if(!pName.trim()){setErr("name");return;}
    if(!pType){setErr("type");return;}
    if(pType==="combo"&&!isValidComboQty(pQty)){setErr("qty");return;}
    if(!pPrice){setErr("price");return;}
    onSave({id:Date.now(),name:pName.trim(),type:pType,qty:pType==="combo"?parseInt(pQty):null,price:parseInt(pPrice)});
  };
  return (
    <div className="izi-cfg">
      <style>{CFG_CSS}</style>
      <div style={{marginBottom:14}}>
        <label htmlFor="cfgPackName" style={cfgLabelS}>NOMBRE DEL PAQUETE *</label>
        <input id="cfgPackName" ref={nameRef} value={pName} onChange={e=>{setPName(e.target.value);clearErr("name");}} className={err==="name"?"cfg-err":undefined} aria-invalid={err==="name"} aria-describedby={err==="name"?"cfgPackNameErr":undefined} style={cfgFieldS}/>
        {err==="name"&&<CfgFieldErr id="cfgPackNameErr" text="Ingresá un nombre para el paquete"/>}
      </div>
      <span id="cfgPackTypeLbl" style={cfgLabelS}>ELEGIR EL TIPO DE CLASE</span>
      <div ref={typeRef} role="group" aria-labelledby="cfgPackTypeLbl" aria-describedby={err==="type"?"cfgPackTypeErr":undefined} style={{display:"flex",gap:8,marginBottom:err==="type"?0:14}}>
        {[["individual","🎯 Individual"],["combo","📦 Combo"],["mensual","📅 Mensual"]].map(([k,l])=>(
          <button key={k} onClick={()=>{setPType(k);clearErr("type");}} aria-pressed={pType===k} className={err==="type"?"cfg-err":undefined} style={{flex:1,minWidth:0,height:44,padding:"0 2px",borderRadius:14,fontSize:"clamp(11px, 3.4vw, 13px)",whiteSpace:"nowrap",...cfgOptS(pType===k)}}>{l}</button>
        ))}
      </div>
      {err==="type"&&<div style={{marginBottom:14}}><CfgFieldErr id="cfgPackTypeErr" text="Elegí el tipo de clase"/></div>}
      {pType==="combo"&&(
        <div style={{marginBottom:14}}>
          <label htmlFor="cfgPackQty" style={cfgLabelS}>CANTIDAD DE CLASES</label>
          <input id="cfgPackQty" ref={qtyRef} type="text" inputMode="numeric" pattern="[0-9]*" value={pQty} onChange={e=>{setPQty(e.target.value);clearErr("qty");}} className={err==="qty"?"cfg-err":undefined} aria-invalid={err==="qty"} aria-describedby={err==="qty"?"cfgPackQtyErr":undefined} style={cfgFieldS}/>
          {err==="qty"&&<CfgFieldErr id="cfgPackQtyErr" text="Ingresá la cantidad de clases"/>}
        </div>
      )}
      {/* Wrapping <label> = accessible name for MoneyInput (shared component, left untouched). */}
      <label ref={priceRef} className={err==="price"?"cfg-err-wrap":undefined} style={{display:"block",marginBottom:err==="price"?0:18}}>
        <span style={cfgLabelS}>PRECIO ({currency||getCUR()}) *</span>
        {/* " ": MoneyInput falls back to a "0" placeholder when given an empty one — the field must look empty. */}
        <MoneyInput value={parseInt(pPrice)||0} onChange={v=>{setPPrice(v);clearErr("price");}} placeholder=" " style={cfgFieldS}/>
      </label>
      {err==="price"&&<div style={{marginBottom:18}}><CfgFieldErr id="cfgPackPriceErr" text="Ingresá el precio"/></div>}
      <div style={{display:"flex",gap:10}}>
        <button onClick={onCancel} style={cfgCancelS}>Cancelar</button>
        <button onClick={save} style={cfgSaveS}>Guardar</button>
      </div>
    </div>
  );
}

function NewPackageModal({ onSave, onClose, currency }) {
  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.5)",zIndex:999,display:"flex",alignItems:"center",justifyContent:"center",padding:"0 20px"}}>
      <div style={{background:C.white,borderRadius:20,padding:24,width:"100%",boxShadow:"0 20px 60px rgba(0,0,0,0.2)",border:"1.5px solid "+C.blue2,maxHeight:"90vh",overflowY:"auto",boxSizing:"border-box"}}>
        <div style={{fontWeight:800,fontSize:17,color:C.text,marginBottom:20}}>Nuevo paquete</div>
        <PackageForm onSave={onSave} onCancel={onClose} currency={currency}/>
      </div>
    </div>
  );
}

// --- FamilyManager: shared component for managing families ---
const FamilyManager = forwardRef(function FamilyManager({ families, setFamilies, students, onUpdateStudent, onAddStudent, onClose, hideCreateButton }, ref) {
  const [step,setStep]=useState((families||[]).length>0?"list":"create");
  const [fName,setFName]=useState("");
  const [fRespName,setFRespName]=useState("");
  const [fRespPhone,setFRespPhone]=useState("");
  const [fRespEmail,setFRespEmail]=useState("");
  const [fRespStudentId,setFRespStudentId]=useState(null);
  const [editFamilyId,setEditFamilyId]=useState(null);
  const [pendingMembers,setPendingMembers]=useState([]);
  const [hasChanges,setHasChanges]=useState(false);
  const [addingMember,setAddingMember]=useState(false);
  const [newMemberName,setNewMemberName]=useState("");
  const [confirmDeleteId,setConfirmDeleteId]=useState(null);
  const iS={width:"100%",padding:"10px 12px",borderRadius:10,border:"1.5px solid "+C.border,fontSize:13,boxSizing:"border-box",background:C.white,color:C.text,outline:"none"};

  const startCreate=()=>{
    setStep("create");setFName("");setFRespName("");setFRespPhone("");setFRespEmail("");setFRespStudentId(null);setPendingMembers([]);setAddingMember(false);setNewMemberName("");
  };

  useImperativeHandle(ref,()=>({openCreate:startCreate}));

  const createMember=(extra={})=>{
    const nm=newMemberName.trim();
    if(!nm||!onAddStudent) return null;
    const newS={id:Date.now(),name:nm,avatar:nm[0].toUpperCase(),status:"active",combos:[],sport:"",phone:"",email:"",...extra};
    onAddStudent(newS);
    setNewMemberName("");
    setAddingMember(false);
    return newS;
  };

  const linkRepStudent=(st)=>{
    setFRespStudentId(st.id);
    setFRespName(st.name);
    if(st.phone) setFRespPhone(st.phone);
    if(st.email) setFRespEmail(st.email);
    if(editFamilyId) setHasChanges(true);
  };

  const unlinkRepStudent=()=>{
    setFRespStudentId(null);
    if(editFamilyId) setHasChanges(true);
  };

  const createRepAsStudent=(name)=>{
    const nm=name.trim();
    if(!nm||!onAddStudent) return;
    const newS={id:Date.now(),name:nm,avatar:nm[0].toUpperCase(),status:"active",combos:[],sport:"",phone:"",email:""};
    onAddStudent(newS);
    linkRepStudent(newS);
  };

  const useRepNameOnly=(name)=>{
    setFRespName(name.trim());
    setFRespStudentId(null);
    if(editFamilyId) setHasChanges(true);
  };

  const repNoResultsSlot=(query)=>(
    <div style={{padding:10}}>
      <div style={{fontSize:11,color:C.mutedDark,marginBottom:8}}>No se encontró ningún alumno con ese nombre.</div>
      <button onClick={()=>createRepAsStudent(query)} style={{width:"100%",marginBottom:6,padding:"9px 10px",borderRadius:8,border:"none",background:"linear-gradient(135deg,#52C048,#65CE5A)",color:C.white,fontSize:12,fontWeight:700,cursor:"pointer"}}>+ Crear como alumno</button>
      <button onClick={()=>useRepNameOnly(query)} style={{width:"100%",padding:"9px 10px",borderRadius:8,border:"1.5px solid "+C.border,background:C.white,color:C.mutedDark,fontSize:12,fontWeight:700,cursor:"pointer"}}>Usar solo como representante</button>
    </div>
  );

  const handleCreate=()=>{
    if(!fRespName.trim()) return;
    const id=Date.now();
    const name=fName.trim()||("Familia "+fRespName.trim().split(" ")[0]);
    setFamilies(p=>[...p,{id,name,responsible:{name:fRespName.trim(),phone:fRespPhone.trim(),email:fRespEmail.trim(),studentId:fRespStudentId||null},createdAt:new Date().toISOString().slice(0,10)}]);
    pendingMembers.forEach(sid=>{
      const st=students.find(s=>s.id===sid);
      if(st&&onUpdateStudent) onUpdateStudent({...st,familyId:id});
    });
    setFName("");setFRespName("");setFRespPhone("");setFRespEmail("");setFRespStudentId(null);setPendingMembers([]);setStep("list");
  };

  const startEdit=(fam)=>{
    setEditFamilyId(fam.id);
    setFName(fam.name||"");
    setFRespName(fam.responsible?.name||"");
    setFRespPhone(fam.responsible?.phone||"");
    setFRespEmail(fam.responsible?.email||"");
    setFRespStudentId(fam.responsible?.studentId||null);
    setAddingMember(false);setNewMemberName("");
    setHasChanges(false);
  };

  const saveEdit=(famId)=>{
    if(!fRespName.trim()) return;
    setFamilies(p=>p.map(x=>x.id===famId?{...x,name:fName.trim()||x.name,responsible:{name:fRespName.trim(),phone:fRespPhone.trim(),email:fRespEmail.trim(),studentId:fRespStudentId||null}}:x));
    setEditFamilyId(null);setHasChanges(false);
  };

  const cancelEdit=()=>{
    setEditFamilyId(null);setFName("");setFRespName("");setFRespPhone("");setFRespEmail("");setFRespStudentId(null);setAddingMember(false);setNewMemberName("");setHasChanges(false);
  };

  const addMember=(studentId,familyId)=>{
    const st=students.find(s=>s.id===studentId);
    if(st&&onUpdateStudent){onUpdateStudent({...st,familyId});setHasChanges(true);}
  };

  const removeMember=(studentId)=>{
    const st=students.find(s=>s.id===studentId);
    if(st&&onUpdateStudent){onUpdateStudent({...st,familyId:null});setHasChanges(true);}
  };

  const deleteFamily=(fam)=>{
    const members=students.filter(s=>s.familyId===fam.id);
    members.forEach(m=>removeMember(m.id));
    setFamilies(p=>p.filter(x=>x.id!==fam.id));
    if(editFamilyId===fam.id) cancelEdit();
    setConfirmDeleteId(null);
  };

  // CREATE STEP
  if(step==="create"){
    return (
      <div>
        <div style={{fontSize:12,color:"#1565C0",fontWeight:700,marginBottom:10}}>RESPONSABLE DE PAGO *</div>
        {fRespStudentId?(
          <div style={{display:"flex",alignItems:"center",gap:8,padding:"8px 10px",background:C.blueL,borderRadius:10,marginBottom:6}}>
            <div style={{width:24,height:24,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:10,fontWeight:700,color:C.white,flexShrink:0}}>{fRespName.trim()[0]?.toUpperCase()}</div>
            <span style={{flex:1,fontSize:13,fontWeight:700,color:C.text}}>{fRespName}</span>
            <button onClick={unlinkRepStudent} style={{background:"none",border:"none",cursor:"pointer",fontSize:12,color:"#C62828"}}>✕</button>
          </div>
        ):(
          <>
            <div style={{marginBottom:6}}><input value={fRespName} onChange={e=>setFRespName(e.target.value)} placeholder="Nombre del responsable *" style={iS}/></div>
            <div style={{marginBottom:6,fontSize:11,color:C.mutedDark}}>O buscar un alumno existente:</div>
            <StudentSearch students={students} selected={[]} onAdd={linkRepStudent} noResultsSlot={repNoResultsSlot}/>
          </>
        )}
        <div style={{marginBottom:6}}><input value={fRespPhone} onChange={e=>setFRespPhone(e.target.value)} placeholder="Teléfono" style={iS}/></div>
        <div style={{marginBottom:10}}><input value={fRespEmail} onChange={e=>setFRespEmail(e.target.value)} placeholder="Email" style={iS}/></div>
        <div style={{marginBottom:10}}><label style={{fontSize:11,color:C.mutedDark,display:"block",marginBottom:3}}>Nombre de la familia (opcional)</label><input value={fName} onChange={e=>setFName(e.target.value)} placeholder={"Ej: Familia "+(fRespName.trim().split(" ")[0]||"...")} style={iS}/></div>

        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:8,marginTop:16}}>
          <div style={{fontSize:12,color:"#1565C0",fontWeight:700}}>MIEMBROS DE LA FAMILIA</div>
          <button onClick={()=>setAddingMember(true)} style={{padding:"6px 12px",borderRadius:10,border:"none",background:"linear-gradient(135deg,#52C048,#65CE5A)",color:C.white,fontSize:11,cursor:"pointer",fontWeight:800,letterSpacing:0.3}}>+ CREAR ALUMNO</button>
        </div>
        {pendingMembers.map(sid=>{
          const s=students.find(x=>x.id===sid);
          if(!s) return null;
          return (
            <div key={sid} style={{display:"flex",alignItems:"center",gap:8,padding:"6px 0",fontSize:13,color:C.text}}>
              <div style={{width:24,height:24,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:10,fontWeight:700,color:C.white}}>{s.avatar}</div>
              <span style={{flex:1}}>{s.name}</span>
              <button onClick={()=>setPendingMembers(p=>p.filter(x=>x!==sid))} style={{background:"none",border:"none",cursor:"pointer",fontSize:12,color:"#C62828"}}>✕</button>
            </div>
          );
        })}
        {addingMember&&(
          <div style={{display:"flex",gap:8,marginTop:6,marginBottom:6}}>
            <input value={newMemberName} onChange={e=>setNewMemberName(e.target.value)} placeholder="Nombre del nuevo alumno" style={{...iS,flex:1}} autoFocus/>
            <button onClick={()=>{const newS=createMember();if(newS) setPendingMembers(p=>[...p,newS.id]);}} disabled={!newMemberName.trim()} style={{padding:"8px 14px",borderRadius:10,border:"none",background:newMemberName.trim()?"linear-gradient(135deg,#52C048,#65CE5A)":"#ccc",color:C.white,fontSize:11,cursor:newMemberName.trim()?"pointer":"not-allowed",fontWeight:700,whiteSpace:"nowrap",flexShrink:0}}>OK</button>
            <button onClick={()=>{setAddingMember(false);setNewMemberName("");}} style={{background:"none",border:"none",cursor:"pointer",fontSize:14,color:"#C62828",flexShrink:0}}>✕</button>
          </div>
        )}
        <StudentSearch students={students.filter(s=>!s.familyId)} selected={pendingMembers.map(id=>({id}))} onAdd={s=>setPendingMembers(p=>[...p,s.id])}/>

        <div style={{display:"flex",gap:8,marginTop:16}}>
          <button onClick={()=>{if((families||[]).length>0)setStep("list");else if(onClose)onClose();}} style={{flex:1,padding:"13px",borderRadius:12,border:"1.5px solid "+C.border,background:C.white,cursor:"pointer",fontSize:14,color:C.mutedDark,fontWeight:700}}>Cancelar</button>
          <button onClick={handleCreate} disabled={!fRespName.trim()} style={{flex:1,padding:"13px",borderRadius:12,border:"none",background:fRespName.trim()?"linear-gradient(135deg,#52C048,#65CE5A)":"#ccc",color:C.white,cursor:fRespName.trim()?"pointer":"not-allowed",fontSize:14,fontWeight:800}}>Guardar</button>
        </div>
      </div>
    );
  }

  // LIST STEP
  return (
    <div>
      {(families||[]).map(fam=>{
        const members=students.filter(s=>s.familyId===fam.id);
        const isEditing=editFamilyId===fam.id;

        return (
          <div key={fam.id} style={{background:C.white,borderRadius:14,padding:16,marginBottom:10,border:isEditing?"2px solid #1565C0":"1px solid "+C.border}}>
            {/* Header */}
            <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:10}}>
              <div style={{width:36,height:36,borderRadius:10,background:"linear-gradient(135deg,#1565C0,#42A5F5)",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87"/><path d="M16 3.13a4 4 0 010 7.75"/></svg>
                    </div>
              <div style={{flex:1}}>
                {isEditing?(
                  <input value={fName} onChange={e=>{setFName(e.target.value);setHasChanges(true);}} style={{...iS,fontWeight:700,fontSize:14}} placeholder="Nombre de la familia"/>
                ):(
                  <div>
                    <div style={{fontWeight:700,fontSize:14,color:C.text}}>{fam.name}</div>
                    {fam.responsible?.name&&<div style={{fontSize:11,color:C.mutedDark}}>Responsable: {fam.responsible.name}</div>}
                  </div>
                )}
              </div>
              {!isEditing&&(
                <div style={{display:"flex",gap:6}}>
                  <button onClick={()=>startEdit(fam)} style={{background:C.blueL,border:"none",borderRadius:"50%",width:30,height:30,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={C.blue2} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                    </button>
                  <button onClick={()=>setConfirmDeleteId(fam.id)} style={{background:"#FFEBEE",border:"none",borderRadius:"50%",width:30,height:30,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#C62828" strokeWidth="3" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                  </button>
                </div>
              )}
            </div>

            {/* Confirmación de borrado (reemplaza window.confirm, no soportado en algunos entornos) */}
            {confirmDeleteId===fam.id&&(
              <div style={{marginBottom:10,padding:10,borderRadius:10,background:"#FFEBEE",border:"1px solid #FFCDD2"}}>
                <div style={{fontSize:12,color:"#C62828",fontWeight:600,marginBottom:8}}>¿Eliminar {fam.name}? Los alumnos no se eliminarán.</div>
                <div style={{display:"flex",gap:8}}>
                  <button onClick={()=>setConfirmDeleteId(null)} style={{flex:1,padding:"8px",borderRadius:10,border:"1.5px solid "+C.border,background:C.white,cursor:"pointer",fontSize:12,color:C.mutedDark,fontWeight:700}}>Cancelar</button>
                  <button onClick={()=>deleteFamily(fam)} style={{flex:1,padding:"8px",borderRadius:10,border:"none",background:"#C62828",color:C.white,cursor:"pointer",fontSize:12,fontWeight:800}}>Eliminar</button>
                </div>
              </div>
            )}

            {/* Responsable edit */}
            {isEditing&&(
              <div style={{marginBottom:10,paddingBottom:10,borderBottom:"1px solid "+C.border}}>
                <div style={{fontSize:11,color:"#1565C0",fontWeight:700,marginBottom:6}}>RESPONSABLE</div>
                {fRespStudentId?(
                  <div style={{display:"flex",alignItems:"center",gap:8,padding:"6px 8px",background:C.blueL,borderRadius:8,marginBottom:4}}>
                    <div style={{width:20,height:20,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:9,fontWeight:700,color:C.white,flexShrink:0}}>{fRespName.trim()[0]?.toUpperCase()}</div>
                    <span style={{flex:1,fontSize:12,fontWeight:700,color:C.text}}>{fRespName}</span>
                    <button onClick={unlinkRepStudent} style={{background:"none",border:"none",cursor:"pointer",fontSize:11,color:"#C62828"}}>✕</button>
                  </div>
                ):(
                  <>
                    <div style={{marginBottom:4}}><input value={fRespName} onChange={e=>{setFRespName(e.target.value);setHasChanges(true);}} placeholder="Nombre" style={{...iS,fontSize:12,padding:"8px 10px"}}/></div>
                    <div style={{marginBottom:4,fontSize:10,color:C.mutedDark}}>O buscar un alumno existente:</div>
                    <StudentSearch students={students} selected={[]} onAdd={linkRepStudent} noResultsSlot={repNoResultsSlot}/>
                  </>
                )}
                <div style={{marginBottom:4}}><input value={fRespPhone} onChange={e=>{setFRespPhone(e.target.value);setHasChanges(true);}} placeholder="Teléfono" style={{...iS,fontSize:12,padding:"8px 10px"}}/></div>
                <div><input value={fRespEmail} onChange={e=>{setFRespEmail(e.target.value);setHasChanges(true);}} placeholder="Email" style={{...iS,fontSize:12,padding:"8px 10px"}}/></div>
              </div>
            )}

            {/* Members */}
            <div style={{paddingTop:isEditing?0:10,borderTop:isEditing?"none":"1px solid "+C.border}}>
              <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:6}}>
                <div style={{fontSize:11,color:C.mutedDark,fontWeight:700}}>MIEMBROS ({members.length})</div>
                {isEditing&&<button onClick={()=>setAddingMember(true)} style={{padding:"5px 10px",borderRadius:8,border:"none",background:"linear-gradient(135deg,#52C048,#65CE5A)",color:C.white,fontSize:10,cursor:"pointer",fontWeight:800,letterSpacing:0.3}}>+ CREAR ALUMNO</button>}
              </div>
              {members.map(m=>(
                <div key={m.id} style={{display:"flex",alignItems:"center",gap:8,padding:"5px 0",fontSize:13,color:C.text}}>
                  <div style={{width:24,height:24,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:10,fontWeight:700,color:C.white}}>{m.avatar}</div>
                  <span style={{flex:1}}>{m.name}</span>
                  {isEditing&&<button onClick={()=>removeMember(m.id)} style={{background:"none",border:"none",cursor:"pointer",fontSize:12,color:"#C62828"}}>✕</button>}
                </div>
              ))}
              {isEditing&&(
                <div style={{marginTop:8}}>
                  {addingMember&&(
                    <div style={{display:"flex",gap:6,marginBottom:6}}>
                      <input value={newMemberName} onChange={e=>setNewMemberName(e.target.value)} placeholder="Nombre del nuevo alumno" style={{...iS,fontSize:12,padding:"8px 10px",flex:1}} autoFocus/>
                      <button onClick={()=>{if(createMember({familyId:fam.id})) setHasChanges(true);}} disabled={!newMemberName.trim()} style={{padding:"6px 12px",borderRadius:8,border:"none",background:newMemberName.trim()?"linear-gradient(135deg,#52C048,#65CE5A)":"#ccc",color:C.white,fontSize:10,cursor:newMemberName.trim()?"pointer":"not-allowed",fontWeight:700,whiteSpace:"nowrap",flexShrink:0}}>OK</button>
                      <button onClick={()=>{setAddingMember(false);setNewMemberName("");}} style={{background:"none",border:"none",cursor:"pointer",fontSize:13,color:"#C62828",flexShrink:0}}>✕</button>
                    </div>
                  )}
                  <StudentSearch students={students.filter(s=>!s.familyId)} selected={members} onAdd={s=>addMember(s.id,fam.id)}/>
                </div>
              )}
            </div>

            {/* Cancel / Save buttons */}
            {isEditing&&(
              <div style={{display:"flex",gap:8,marginTop:12}}>
                <button onClick={cancelEdit} style={{flex:1,padding:"11px",borderRadius:12,border:"1.5px solid "+C.border,background:C.white,cursor:"pointer",fontSize:13,color:C.mutedDark,fontWeight:700}}>Cancelar</button>
                <button onClick={()=>saveEdit(fam.id)} style={{flex:1,padding:"11px",borderRadius:12,border:"none",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",color:C.white,cursor:"pointer",fontSize:13,fontWeight:800}}>Guardar</button>
              </div>
            )}
          </div>
        );
      })}

      {!hideCreateButton&&<button onClick={startCreate} style={{width:"100%",padding:"15px",borderRadius:14,border:"none",background:"linear-gradient(135deg,#52C048,#65CE5A)",color:C.white,fontSize:15,cursor:"pointer",fontWeight:800,marginTop:8}}>+ Crear Nuevo Grupo Familiar</button>}
    </div>
  );
});


function ConfigScreen({ onClose, courts, setCourts, packages, setPackages, families, setFamilies, students, onUpdateStudent, onAddStudent, coachProfile, onSaveProfile, initialTab }) {
  const [section,setSection]=useState(initialTab||"general");
  const [showNewCourt,setShowNewCourt]=useState(false);
  const [showNewPack,setShowNewPack]=useState(false);
  const [showNewFamily,setShowNewFamily]=useState(false);
  const [fName,setFName]=useState(""); const [fRespName,setFRespName]=useState(""); const [fRespPhone,setFRespPhone]=useState(""); const [fRespEmail,setFRespEmail]=useState("");
  const [editFamilyId,setEditFamilyId]=useState(null);
  const [cName,setCName]=useState(""); const [cAddr,setCAddr]=useState(""); const [cCity,setCCity]=useState("");
  const [courtNameErr,setCourtNameErr]=useState(false); // "Guardar" without a court name — display only
  const courtNameRef=useRef(null);
  useEffect(()=>{if(courtNameErr&&courtNameRef.current){courtNameRef.current.focus();if(courtNameRef.current.scrollIntoView)courtNameRef.current.scrollIntoView({block:"center",behavior:"smooth"});}},[courtNameErr]);
  // Canchas/Paquetes cards: same structure, harmonised with the onboarding design system (radius/border/tile).
  const cfgCardS={marginBottom:10,borderRadius:16,border:"1px solid rgba(26,61,181,0.10)",boxShadow:"0 2px 10px rgba(26,61,181,0.06)"};
  const cfgTileS={width:44,height:44,borderRadius:12,background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:20,flexShrink:0};
  const cfgAddS={width:"100%",height:52,borderRadius:14,border:"1.5px dashed "+C.blue2,background:C.blueL,color:C.blue2,fontSize:15,cursor:"pointer",fontWeight:700,marginTop:4};
  // Profile fields — init from coachProfile
  const [profName,setProfName]=useState(coachProfile?.name||"");
  const [profEmail,setProfEmail]=useState(coachProfile?.email||"");
  const [profPhone,setProfPhone]=useState(coachProfile?.phone||"");
  const [profSport,setProfSport]=useState(coachProfile?.sport||"");
  const [profPhoto,setProfPhoto]=useState(coachProfile?.photo||null);
  const [profSaved,setProfSaved]=useState(false);
  const [profSaving,setProfSaving]=useState(false);
  const [profError,setProfError]=useState(false);
  const [oldPass,setOldPass]=useState(""); const [newPass,setNewPass]=useState(""); const [newPass2,setNewPass2]=useState("");
  const [passBusy,setPassBusy]=useState(false);
  const [passResult,setPassResult]=useState(null); // {ok,message} from changePassword
  const iS={width:"100%",padding:"10px 12px",borderRadius:12,border:"1.5px solid "+C.border,fontSize:13,boxSizing:"border-box",background:C.white,color:C.text,outline:"none"};
  const packTypeLabel=(t)=>t==="individual"?"Individual":t==="combo"?"Combo clases":"Mensual";
  const packIcon=(t)=>t==="individual"?"🎯":t==="combo"?"📦":"📅";
  const TABS=[["general","👤 Perfil"],["security","🔒 Seguridad"],["courts","🏟 Canchas"],["packages","💳 Paquetes"],["families","👨‍👩‍👧 Familias"]];

  const handleChangePassword=async()=>{
    setPassBusy(true);setPassResult(null);
    const result=await changePassword({client:supabase,currentPassword:oldPass,newPassword:newPass,confirmPassword:newPass2});
    setPassBusy(false);setPassResult(result);
    if(result.ok){setOldPass("");setNewPass("");setNewPass2("");}
  };

  const handlePhotoChange=(e)=>handlePhotoFile(e,setProfPhoto);

  const handleSaveProfile=async()=>{
    setProfSaving(true);setProfError(false);
    const result=await onSaveProfile({...coachProfile,name:profName,email:profEmail,phone:profPhone,sport:profSport,photo:profPhoto});
    setProfSaving(false);
    if(result.ok){
      setProfSaved(true);
      setTimeout(()=>setProfSaved(false),2000);
    } else {
      setProfError(true);
    }
  };
  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:299,display:"flex",flexDirection:"column",background:C.bg}}>
      <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"calc(14px + var(--safe-top)) 16px 14px",display:"flex",alignItems:"center",gap:12,flexShrink:0}}>
        <button onClick={onClose} style={{background:C.whiteA,border:"none",borderRadius:"50%",width:32,height:32,cursor:"pointer",color:C.white,fontSize:20,display:"flex",alignItems:"center",justifyContent:"center"}}>{"‹"}</button>
        <span style={{flex:1,fontWeight:800,fontSize:16,color:C.white}}>Configuración</span>
      </div>
      {/* Tabs */}
      <div style={{display:"flex",background:C.white,borderBottom:"1px solid "+C.border,flexShrink:0,overflowX:"auto"}}>
        {TABS.map(([k,l])=>(
          <button key={k} onClick={()=>setSection(k)} style={{flexShrink:0,padding:"12px 14px",border:"none",background:"none",cursor:"pointer",fontSize:12,fontWeight:700,color:section===k?C.blue2:C.mutedDark,borderBottom:"3px solid "+(section===k?C.blue2:"transparent"),whiteSpace:"nowrap"}}>{l}</button>
        ))}
      </div>
      <div style={{flex:1,overflowY:"auto",padding:16}}>

        {section==="general"&&(
          <>
            {/* Photo upload */}
            <div style={{textAlign:"center",marginBottom:24}}>
              <div style={{position:"relative",display:"inline-block"}}>
                {profPhoto
                  ?<img src={profPhoto} style={{width:90,height:90,borderRadius:"50%",objectFit:"cover",border:"3px solid "+C.blue2}}/>
                  :<div style={{width:90,height:90,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:28,fontWeight:900,color:C.white,border:"3px solid "+C.blue2}}>
                    {profName?profName[0].toUpperCase():"C"}
                  </div>
                }
                <label htmlFor="prof-photo-input" style={{position:"absolute",bottom:0,right:0,width:28,height:28,borderRadius:"50%",background:C.blue2,display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer",border:"2px solid #fff"}}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/><circle cx="12" cy="13" r="4"/></svg>
                </label>
                <input id="prof-photo-input" type="file" accept="image/*" onChange={handlePhotoChange} style={{display:"none"}}/>
              </div>
              <div style={{fontSize:13,color:C.mutedDark,marginTop:8}}>Tocá el ícono para cambiar la foto</div>
            </div>
            {/* Fields */}
            {[
              {l:"Nombre",v:profName,s:setProfName,p:"Tu nombre completo"},
              {l:"Deporte",v:profSport,s:setProfSport,p:"Tenis, Fútbol, Natación..."},
              {l:"Email",v:profEmail,s:setProfEmail,p:"tu@correo.com"},
              {l:"Teléfono",v:profPhone,s:setProfPhone,p:"0981 000 000"},
            ].map(f=>(
              <div key={f.l} style={{marginBottom:14}}>
                <label style={{fontSize:12,color:C.blue2,fontWeight:700,display:"block",marginBottom:6}}>{f.l.toUpperCase()}</label>
                <input value={f.v} onChange={e=>f.s(e.target.value)} placeholder={f.p} style={iS}/>
              </div>
            ))}
            <button onClick={handleSaveProfile} disabled={profSaving} style={{width:"100%",padding:"14px",borderRadius:12,border:"none",background:profSaved?"linear-gradient(135deg,#2E7D32,#65CE5A)":"linear-gradient(135deg,#0D1B4B,#1A3DB5)",color:C.white,fontSize:14,cursor:profSaving?"default":"pointer",fontWeight:700,marginBottom:profError?8:20,transition:"background 0.3s",opacity:profSaving?0.7:1}}>
              {profSaving?"Guardando...":profSaved?"✓ Guardado!":"Guardar cambios"}
            </button>
            {profError&&(
              <div style={{marginBottom:20,padding:10,borderRadius:10,background:"#FFEBEE",border:"1px solid #FFCDD2"}}>
                <div style={{fontSize:12,color:"#C62828"}}>No pudimos guardar los cambios. Revisá tu conexión e intentá de nuevo.</div>
              </div>
            )}
            {profPhoto&&(
              <button onClick={()=>setProfPhoto(null)} style={{width:"100%",padding:"12px",borderRadius:12,border:"1.5px solid #FFEBEE",background:"#FFEBEE",color:"#C62828",fontSize:13,cursor:"pointer",fontWeight:700,marginBottom:20}}>
                🗑 Eliminar foto
              </button>
            )}
          </>
        )}

        {section==="security"&&(
          <WhiteCard>
            <div style={{fontSize:14,fontWeight:700,color:C.text,marginBottom:14}}>Cambiar contraseña</div>
            {[{l:"Contraseña actual",v:oldPass,s:setOldPass,a:"current-password"},{l:"Nueva contraseña",v:newPass,s:setNewPass,a:"new-password"},{l:"Confirmar nueva",v:newPass2,s:setNewPass2,a:"new-password"}].map(f=>(
              <div key={f.l} style={{marginBottom:12}}>
                <label style={{fontSize:12,color:C.blue2,fontWeight:700,display:"block",marginBottom:4}}>{f.l.toUpperCase()}</label>
                <input type="password" autoComplete={f.a} aria-label={f.l} value={f.v} onChange={e=>{f.s(e.target.value);setPassResult(null);}} placeholder="••••••••" style={iS}/>
              </div>
            ))}
            {passResult&&(
              <div role="status" style={{marginBottom:10,padding:10,borderRadius:10,fontSize:12,background:passResult.ok?"#E8F5E9":"#FFEBEE",border:"1px solid "+(passResult.ok?"#C8E6C9":"#FFCDD2"),color:passResult.ok?"#2E7D32":"#C62828"}}>{passResult.message}</div>
            )}
            <button onClick={handleChangePassword} disabled={passBusy} style={{width:"100%",padding:"12px",borderRadius:12,border:"none",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",color:C.white,fontSize:14,cursor:passBusy?"default":"pointer",opacity:passBusy?0.6:1,fontWeight:700,marginTop:4}}>{passBusy?"Actualizando...":"Actualizar contraseña"}</button>
          </WhiteCard>
        )}

        {section==="courts"&&(
          <>
            <div style={{fontSize:13,color:C.mutedDark,marginBottom:16}}>Configurá los lugares donde dás clases. Aparecerán como opciones rápidas al crear una clase.</div>
            {courts.map(c=>(
              <WhiteCard key={c.id} style={cfgCardS}>
                <div style={{display:"flex",alignItems:"center",gap:12}}>
                  <div style={cfgTileS}>🏟</div>
                  <div style={{flex:1}}>
                    <div style={{fontWeight:700,fontSize:15,color:C.text}}>{c.name}</div>
                    {c.address&&<div style={{fontSize:12,color:C.mutedDark}}>📍 {c.address}</div>}
                    {c.city&&<div style={{fontSize:11,color:C.mutedDark}}>{c.city}</div>}
                  </div>
                  <button onClick={()=>setCourts(p=>p.filter(x=>x.id!==c.id))} style={{background:"#FFEBEE",border:"none",borderRadius:"50%",width:30,height:30,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#C62828" strokeWidth="3" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                  </button>
                </div>
              </WhiteCard>
            ))}
            {courts.length===0&&<div style={{textAlign:"center",padding:"24px 0",color:C.mutedDark,fontSize:13}}>Aún no hay canchas configuradas</div>}
            {showNewCourt?(
              <WhiteCard style={{border:"1.5px solid "+C.blue2,borderRadius:16}}>
                <div className="izi-cfg">
                  <style>{CFG_CSS}</style>
                  <div style={{fontWeight:800,fontSize:15,color:C.text,marginBottom:14}}>Nueva cancha</div>
                  <div style={{marginBottom:14}}>
                    <label htmlFor="cfgCourtName" style={cfgLabelS}>NOMBRE *</label>
                    <input id="cfgCourtName" ref={courtNameRef} value={cName} onChange={e=>{setCName(e.target.value);setCourtNameErr(false);}} placeholder="NOMBRE DE LA CANCHA" className={courtNameErr?"cfg-err":undefined} aria-invalid={courtNameErr} aria-describedby={courtNameErr?"cfgCourtNameErr":undefined} style={cfgFieldS}/>
                    {courtNameErr&&<CfgFieldErr id="cfgCourtNameErr" text="Ingresá un nombre para la cancha"/>}
                  </div>
                  <div style={{marginBottom:14}}><label htmlFor="cfgCourtAddr" style={cfgLabelS}>DIRECCIÓN (OPCIONAL)</label><input id="cfgCourtAddr" value={cAddr} onChange={e=>setCAddr(e.target.value)} placeholder="CALLE Y NÚMERO" style={cfgFieldS}/></div>
                  <div style={{marginBottom:18}}><label htmlFor="cfgCourtCity" style={cfgLabelS}>LOCALIDAD (OPCIONAL)</label><input id="cfgCourtCity" value={cCity} onChange={e=>setCCity(e.target.value)} placeholder="CIUDAD O BARRIO" style={cfgFieldS}/></div>
                  <div style={{display:"flex",gap:10}}>
                    <button onClick={()=>{setShowNewCourt(false);setCName("");setCAddr("");setCCity("");setCourtNameErr(false);}} style={cfgCancelS}>Cancelar</button>
                    <button onClick={()=>{if(!cName.trim()){setCourtNameErr(true);return;}setCourts(p=>[...p,{id:Date.now(),name:cName.trim(),address:cAddr.trim(),city:cCity.trim()}]);setCName("");setCAddr("");setCCity("");setCourtNameErr(false);setShowNewCourt(false);}} style={cfgSaveS}>Guardar</button>
                  </div>
                </div>
              </WhiteCard>
            ):(
              <button onClick={()=>setShowNewCourt(true)} style={cfgAddS}>+ Agregar cancha</button>
            )}
          </>
        )}

        {section==="packages"&&(
          <>
            <div style={{fontSize:13,color:C.mutedDark,marginBottom:16}}>Configurá tus paquetes con precios sugeridos. Aparecerán como opciones al actualizar pagos.</div>
            {packages.map(p=>(
              <WhiteCard key={p.id} style={cfgCardS}>
                <div style={{display:"flex",alignItems:"center",gap:12}}>
                  <div style={cfgTileS}>{packIcon(p.type)}</div>
                  <div style={{flex:1}}>
                    <div style={{fontWeight:700,fontSize:15,color:C.text}}>{p.name}</div>
                    <div style={{fontSize:12,color:C.mutedDark}}>{packTypeLabel(p.type)}{p.qty?" · "+p.qty+" clases":""}</div>
                    <div style={{fontSize:13,fontWeight:700,color:C.blue2}}>{fmtMoneyShort(p.price)}</div>
                  </div>
                  <button onClick={()=>setPackages(prev=>prev.filter(x=>x.id!==p.id))} style={{background:"#FFEBEE",border:"none",borderRadius:"50%",width:30,height:30,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#C62828" strokeWidth="3" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                  </button>
                </div>
              </WhiteCard>
            ))}
            {packages.length===0&&<div style={{textAlign:"center",padding:"24px 0",color:C.mutedDark,fontSize:13}}>Aún no hay paquetes configurados</div>}
            {showNewPack?(
              <WhiteCard style={{border:"1.5px solid "+C.blue2,borderRadius:16}}>
                <div style={{fontWeight:800,fontSize:15,color:C.text,marginBottom:14}}>Nuevo paquete</div>
                {/* Same form/rules as NewPackageModal; the form unmounts on close, so it always reopens clean. */}
                <PackageForm onCancel={()=>setShowNewPack(false)} onSave={pkg=>{setPackages(prev=>[...prev,pkg]);setShowNewPack(false);}}/>
              </WhiteCard>
            ):(
              <button onClick={()=>setShowNewPack(true)} style={cfgAddS}>+ Agregar paquete</button>
            )}
          </>
        )}

        {section==="families"&&(
          <>
            <div style={{fontSize:13,color:C.mutedDark,marginBottom:16}}>Agrupá alumnos por familia para gestionar pagos y comunicación con el responsable.</div>
            <FamilyManager families={families} setFamilies={setFamilies} students={students} onUpdateStudent={onUpdateStudent} onAddStudent={onAddStudent}/>
          </>
        )}


      </div>
    </div>
  );
}

function TimePicker({value, onChange, style}) {
  const parts=((value||"08:00")).split(":");
  const [h,setH]=useState(parts[0]||"08");
  const [m,setM]=useState(["00","15","30","45"].includes(parts[1])?parts[1]:"00");
  const hours=Array.from({length:24},(_,i)=>String(i).padStart(2,"0"));
  const mins=["00","15","30","45"];
  const update=(nh,nm)=>{setH(nh);setM(nm);onChange(nh+":"+nm);};
  return (
    <div style={{display:"flex",gap:4}}>
      <select value={h} onChange={e=>update(e.target.value,m)} style={{...style,flex:1}}>
        {hours.map(hh=><option key={hh} value={hh}>{hh}</option>)}
      </select>
      <select value={m} onChange={e=>update(h,e.target.value)} style={{...style,flex:1}}>
        {mins.map(mm=><option key={mm} value={mm}>{mm}</option>)}
      </select>
    </div>
  );
}

function AuthFlow({ onLogin, registerStudentFromInvite, loginStudentFromInvite }) {
  const inviteCode=new URLSearchParams(window.location.search).get("invite")||"";
  // ?registro opens the coach sign-up directly (the website's «Empezar gratis» button).
  const wantsSignup=new URLSearchParams(window.location.search).has("registro");
  const [screen,setScreen]=useState(inviteCode?"register_student":wantsSignup?"register":"login");
  const [email,setEmail]=useState(""); const [pass,setPass]=useState(""); const [name,setName]=useState("");
  const [err,setErr]=useState(""); const [loading,setLoading]=useState(false);
  const [inviteInfo,setInviteInfo]=useState(null);
  // Only meaningful while screen==="register_student" (toggles "Crear cuenta"
  // vs "Ya tengo una cuenta" there) — declared at top level with the other
  // hooks per Rules of Hooks, not inside that conditional branch.
  const [inviteMode,setInviteMode]=useState("create");
  // True only after registerStudentFromInvite reports pendingEmailConfirmation
  // (Frontend-6b) — signUp succeeded but there's no session yet (Confirm
  // Email). Not reachable today (Confirm Email OFF), kept at top level per
  // Rules of Hooks like inviteMode above.
  const [pendingConfirmation,setPendingConfirmation]=useState(false);
  // Frontend-6d: separate state for the coach signup's own "check your
  // email" outcome — deliberately not reusing pendingConfirmation above.
  // Both signUp calls can independently land on session===null, and
  // conflating them would make it ambiguous which flow (and which redirect/
  // resume path) a given screen belongs to. May share visual presentation,
  // never the underlying state.
  const [pendingCoachConfirmation,setPendingCoachConfirmation]=useState(false);
  const iS={width:"100%",padding:"13px 16px",borderRadius:12,border:"1.5px solid rgba(255,255,255,0.3)",fontSize:14,boxSizing:"border-box",background:"rgba(255,255,255,0.15)",color:"#fff",outline:"none",marginBottom:12};
  // Login screen only — clearer inputs that stay below the white "Iniciar sesión" CTA. 16px avoids iOS focus zoom.
  const loginIS={...iS,background:"rgba(255,255,255,0.16)",border:"1.5px solid rgba(255,255,255,0.55)",fontSize:16,lineHeight:"22px",padding:"10px 16px"};

  useEffect(()=>{
    if(!inviteCode) return;
    // Preview is anonymous and only ever learns {valid, coach_name} —
    // coach_id/student_id are not recoverable from the client via the invite
    // code. handleStudentRegister below never touches student_auth/the RPC/
    // reresolve directly — it delegates the entire transaction to
    // registerStudentFromInvite (AuthProvider), which gets the real identity
    // from accept_student_invite's own student_auth row.
    supabase.rpc("get_student_invite_preview",{p_code:inviteCode})
      .then(({data,error})=>{
        if(error||!data?.valid){setErr("El link de invitación no es válido o ya fue usado.");return;}
        setInviteInfo({coach_name:data.coach_name});
      });
  },[]);

  const handleLogin=async()=>{
    if(!email||!pass){setErr("Completá todos los campos.");return;}
    setLoading(true);setErr("");
    const {data,error}=await supabase.auth.signInWithPassword({email,password:pass});
    if(error){setErr(error.message);setLoading(false);return;}
    onLogin(data.user);setLoading(false);
  };

  const handleRegister=async()=>{
    if(!email||!pass||!name){setErr("Completá todos los campos.");return;}
    if(pass.length<6){setErr("La contraseña debe tener al menos 6 caracteres.");return;}
    setLoading(true);setErr("");
    // Mirrors the student invite signup's emailRedirectTo (Frontend-6b) but
    // without ?invite= — this is a coach signup, not a student invitation.
    // Built the same way: browser URL APIs from the current origin/path,
    // never hardcoded to localhost or production.
    const redirectUrl=new URL(window.location.pathname,window.location.origin);
    const {data,error}=await supabase.auth.signUp({email,password:pass,options:{emailRedirectTo:redirectUrl.toString()}});
    if(error){setErr(error.message);setLoading(false);return;}
    if(!data.user){setErr("No se pudo crear la cuenta. Verificá que el email no esté en uso.");setLoading(false);return;}
    if(!data.session){
      // Confirm Email ON: the account exists but there's no session yet —
      // not onLogin-able (that would hand resolveSession an identity with no
      // real session behind it). Nothing more happens in this tab; the real
      // coach_new resolution runs later, for real, once Supabase's own
      // callback delivers an actual session — that's the normal listener
      // path in AuthProvider, no new code needed for it (no ?invite= in this
      // URL, so pendingCallbackInviteRef stays inert and resolveSession runs
      // as usual).
      setPendingCoachConfirmation(true);
      setLoading(false);
      return;
    }
    // No coaches row is created here (Fase C) — resolveSession treats a missing
    // row as PGRST116 and routes to coach_new/onboarding on its own. The only
    // write to `coaches` in the whole signup+onboarding flow is the single
    // upsert in handleOnboardingComplete.
    clearLocalStateExceptOutbox();
    onLogin(data.user);setLoading(false);
  };

  const handleStudentRegister=async()=>{
    if(!email||!pass||!name){setErr("Completá todos los campos.");return;}
    if(pass.length<6){setErr("La contraseña debe tener al menos 6 caracteres.");return;}
    if(!inviteInfo){setErr("Link de invitación inválido.");return;}
    setLoading(true);setErr("");
    // registerStudentFromInvite (AuthProvider) owns the whole transaction —
    // signUp, verifying a real session, accept_student_invite, and
    // reresolve — behind a guard that keeps the auth listener from resolving
    // this account prematurely as coach_new mid-flow. Only {ok} comes back.
    const result=await registerStudentFromInvite({email,password:pass,code:inviteCode});
    if(!result.ok){
      if(result.pendingEmailConfirmation){
        // Not an error — signUp succeeded, just waiting on Confirm Email.
        // Keep ?invite=CODE in the URL (don't clear it here): the real
        // preservation mechanism is emailRedirectTo, but there's no reason
        // to drop it from this tab either while nothing else has happened.
        setPendingConfirmation(true);
        setLoading(false);
        return;
      }
      setErr(result.message||"No pudimos vincular tu cuenta con la invitación. Contactá a tu entrenador.");
      setLoading(false);
      return;
    }
    window.history.replaceState({},"",window.location.pathname);
    setLoading(false);
  };

  const handleStudentLoginWithInvite=async()=>{
    if(!email||!pass){setErr("Completá todos los campos.");return;}
    if(!inviteInfo){setErr("Link de invitación inválido.");return;}
    setLoading(true);setErr("");
    // Same shared transaction as handleStudentRegister, just authenticating
    // an existing account instead of creating one — loginStudentFromInvite
    // (AuthProvider) owns signInWithPassword, the RPC, and reresolve.
    const result=await loginStudentFromInvite({email,password:pass,code:inviteCode});
    if(!result.ok){
      setErr(result.message||"No pudimos vincular esta cuenta con la invitación. Verificá que estés usando la cuenta correcta o contactá a tu entrenador.");
      setLoading(false);
      return;
    }
    window.history.replaceState({},"",window.location.pathname);
    setLoading(false);
  };
  return (
    <div style={{minHeight:"100vh",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",padding:24,paddingBottom:screen==="login"?88:24,boxSizing:"border-box"}}>
      {/* Full logo asset (symbol + wordmark, transparent PNG) with the tagline as text below.
          Login composition raised (extra bottom padding on the container). */}
      {/* Register/Portal screens are taller: smaller logo so they fit a 375x812 screen without scrolling. */}
      <div style={{marginBottom:screen==="login"?36:28,textAlign:"center"}}>
        <img src="/izicoach-logo.png" alt="izicoach" style={{width:screen==="login"?172:140,height:"auto",display:"block",margin:"0 auto"}}/>
        <div style={{fontSize:14,color:"rgba(255,255,255,0.8)",marginTop:10}}>{screen==="register_student"?"Portal del Alumno":"Gestión de clases y pagos"}</div>
      </div>
      {/* All auth screens: shared field font (value 16px avoids iOS focus zoom; placeholder 14px). */}
      <style>{`.izi-auth-input::placeholder{color:rgba(255,255,255,0.75);opacity:1;font-size:14px}`}</style>
      <div style={{width:"100%",maxWidth:380}}>
        {screen==="register_student"?(
          <>
            {inviteInfo&&<div style={{background:"rgba(255,255,255,0.15)",borderRadius:12,padding:"12px 16px",marginBottom:20,textAlign:"center"}}>
              <div style={{fontSize:12,color:"rgba(255,255,255,0.7)"}}>Invitado por</div>
              <div style={{fontSize:16,fontWeight:800,color:"#fff"}}>{inviteInfo.coach_name||inviteInfo.coaches?.name||"tu entrenador"}</div>
            </div>}
            {pendingConfirmation?(
              <div style={{background:"rgba(255,255,255,0.15)",borderRadius:12,padding:"16px",textAlign:"center"}}>
                <div style={{fontSize:16,fontWeight:800,color:"#fff",marginBottom:8}}>Revisá tu correo</div>
                <div style={{fontSize:13,color:"rgba(255,255,255,0.8)",lineHeight:1.5}}>Te enviamos un enlace de confirmación a <strong>{email}</strong>. Después de confirmar tu cuenta, vas a continuar con la vinculación a tu entrenador.</div>
              </div>
            ):(<>
              {inviteInfo&&<div style={{display:"flex",gap:8,marginBottom:20}}>
                <button onClick={()=>{setInviteMode("create");setErr("");}} style={{flex:1,padding:"10px",borderRadius:10,border:"none",cursor:"pointer",fontSize:13,fontWeight:800,background:inviteMode==="create"?"#65CE5A":"rgba(255,255,255,0.15)",color:"#fff"}}>Crear cuenta</button>
                <button onClick={()=>{setInviteMode("login");setErr("");}} style={{flex:1,padding:"10px",borderRadius:10,border:"none",cursor:"pointer",fontSize:13,fontWeight:800,background:inviteMode==="login"?"#65CE5A":"rgba(255,255,255,0.15)",color:"#fff"}}>Ya tengo una cuenta</button>
              </div>}
              {err&&<div style={{background:"rgba(229,57,53,0.3)",borderRadius:10,padding:"10px 14px",fontSize:13,color:"#FFCDD2",marginBottom:16}}>{err}</div>}
              {!err&&inviteMode==="create"&&<>
                <div><input aria-label="Tu nombre" value={name} onChange={e=>setName(e.target.value)} placeholder="TU NOMBRE" className="izi-auth-input" style={{...iS,fontSize:16}}/></div>
                <div><input aria-label="Correo" value={email} onChange={e=>setEmail(e.target.value)} placeholder="CORREO" className="izi-auth-input" style={{...iS,fontSize:16}}/></div>
                <div><input type="password" aria-label="Contraseña" value={pass} onChange={e=>setPass(e.target.value)} placeholder="CONTRASEÑA" className="izi-auth-input" style={{...iS,fontSize:16}}/><div style={{fontSize:11,color:"rgba(255,255,255,0.6)",margin:"-6px 0 14px"}}>Mínimo 6 caracteres</div></div>
                <button onClick={handleStudentRegister} disabled={loading} style={{width:"100%",padding:"14px",borderRadius:14,border:"none",background:"#65CE5A",color:"#fff",fontSize:15,cursor:"pointer",fontWeight:800,marginBottom:16,opacity:loading?0.7:1}}>{loading?"Registrando...":"Crear cuenta de alumno"}</button>
              </>}
              {!err&&inviteMode==="login"&&<>
                <div><input aria-label="Correo" value={email} onChange={e=>setEmail(e.target.value)} placeholder="CORREO" className="izi-auth-input" style={{...iS,fontSize:16}} onKeyDown={e=>e.key==="Enter"&&handleStudentLoginWithInvite()}/></div>
                <div><input type="password" aria-label="Contraseña" value={pass} onChange={e=>setPass(e.target.value)} placeholder="CONTRASEÑA" className="izi-auth-input" style={{...iS,fontSize:16}} onKeyDown={e=>e.key==="Enter"&&handleStudentLoginWithInvite()}/></div>
                <button onClick={handleStudentLoginWithInvite} disabled={loading} style={{width:"100%",padding:"14px",borderRadius:14,border:"none",background:"#65CE5A",color:"#fff",fontSize:15,cursor:"pointer",fontWeight:800,marginBottom:16,opacity:loading?0.7:1}}>{loading?"Entrando...":"Iniciar sesión"}</button>
              </>}
            </>)}
          </>
        ):screen==="login"?(
          <>
            {/* Login-only input look (placeholder/focus/autofill need CSS, scoped to this class). */}
            <style>{`
              .izi-login-input:focus::placeholder{color:transparent}
              .izi-login-input:focus{border-color:rgba(255,255,255,0.95)!important}
              .izi-login-input:-webkit-autofill,.izi-login-input:-webkit-autofill:hover,.izi-login-input:-webkit-autofill:focus{
                -webkit-text-fill-color:#fff;caret-color:#fff;-webkit-box-shadow:0 0 0 1000px #26408F inset;transition:background-color 9999s ease-out 0s}
            `}</style>
            <input className="izi-auth-input izi-login-input" type="email" autoComplete="username" autoCapitalize="none" aria-label="Correo" value={email} onChange={e=>setEmail(e.target.value)} placeholder="TU CORREO" style={loginIS} onKeyDown={e=>e.key==="Enter"&&handleLogin()}/>
            <input className="izi-auth-input izi-login-input" type="password" autoComplete="current-password" aria-label="Contraseña" value={pass} onChange={e=>setPass(e.target.value)} placeholder="CONTRASEÑA" style={loginIS} onKeyDown={e=>e.key==="Enter"&&handleLogin()}/>
            {err&&<div style={{background:"rgba(229,57,53,0.3)",borderRadius:10,padding:"10px 14px",fontSize:13,color:"#FFCDD2",marginBottom:16}}>{err}</div>}
            <button onClick={handleLogin} disabled={loading} style={{width:"100%",padding:"14px",borderRadius:14,border:"none",background:"#fff",color:"#1A3DB5",fontSize:15,cursor:"pointer",fontWeight:800,marginBottom:16,opacity:loading?0.7:1}}>{loading?"Entrando...":"Iniciar sesión"}</button>
            <button onClick={()=>{setScreen("forgot");setErr("");}} style={{display:"block",margin:"-8px auto 12px",background:"none",border:"none",color:"#fff",fontSize:13,fontWeight:700,cursor:"pointer",minHeight:40}}>¿Olvidaste tu contraseña?</button>
            <div style={{textAlign:"center",fontSize:13,color:"rgba(255,255,255,0.75)"}}>¿No tenés cuenta?</div>
            <div style={{textAlign:"center",marginTop:6}}>
              <button onClick={()=>{setScreen("register");setErr("");}} style={{background:"#65CE5A",border:"none",borderRadius:10,cursor:"pointer",padding:"10px 26px",minHeight:40,fontSize:14,color:"#fff",fontWeight:700,letterSpacing:0.4}}>REGISTRARME</button>
            </div>
          </>
        ):screen==="forgot"?(
          <ForgotPasswordForm client={supabase} initialEmail={email} onBack={()=>setScreen("login")}/>
        ):pendingCoachConfirmation?(
          <div style={{background:"rgba(255,255,255,0.15)",borderRadius:12,padding:"16px",textAlign:"center"}}>
            <div style={{fontSize:16,fontWeight:800,color:"#fff",marginBottom:8}}>Revisá tu correo</div>
            <div style={{fontSize:13,color:"rgba(255,255,255,0.8)",lineHeight:1.5}}>Te enviamos un enlace de confirmación a <strong>{email}</strong>. Después de confirmar tu cuenta, vas a poder completar la configuración de IziCoach.</div>
          </div>
        ):(
          <>
            <div><input aria-label="Tu nombre" value={name} onChange={e=>setName(e.target.value)} placeholder="TU NOMBRE" className="izi-auth-input" style={{...iS,fontSize:16}}/></div>
            <div><input aria-label="Correo" value={email} onChange={e=>setEmail(e.target.value)} placeholder="CORREO" className="izi-auth-input" style={{...iS,fontSize:16}}/></div>
            <div><input type="password" aria-label="Contraseña" value={pass} onChange={e=>setPass(e.target.value)} placeholder="CONTRASEÑA" className="izi-auth-input" style={{...iS,fontSize:16}}/><div style={{fontSize:11,color:"rgba(255,255,255,0.6)",margin:"-6px 0 14px"}}>Mínimo 6 caracteres</div></div>
            {err&&<div style={{background:"rgba(229,57,53,0.3)",borderRadius:10,padding:"10px 14px",fontSize:13,color:"#FFCDD2",marginBottom:16}}>{err}</div>}
            <button onClick={handleRegister} disabled={loading} style={{width:"100%",padding:"14px",borderRadius:14,border:"none",background:"#65CE5A",color:"#fff",fontSize:15,cursor:"pointer",fontWeight:800,marginBottom:16,opacity:loading?0.7:1}}>{loading?"Creando cuenta...":"Crear cuenta"}</button>
            <div style={{textAlign:"center",fontSize:13,color:"rgba(255,255,255,0.7)"}}>¿Ya tenés cuenta?{" "}<button onClick={()=>{setScreen("login");setErr("");}} style={{background:"none",border:"none",cursor:"pointer",fontSize:13,color:"#fff",fontWeight:800}}>Iniciar sesión</button></div>
          </>
        )}
      </div>
    </div>
  );
}


function DayPicker({ value, onChange }) {
  const toggle=(d)=>onChange(value.includes(d)?value.filter(x=>x!==d):[...value,d]);
  return (
    <div style={{display:"flex",justifyContent:"space-between"}}>
      {ALL_DAYS.map((day,i)=>{
        const active=value.includes(day);
        return <button key={day} onClick={()=>toggle(day)} style={{width:38,height:38,borderRadius:"50%",border:"none",background:active?"linear-gradient(135deg,#0D1B4B,#1A3DB5)":C.blueL,display:"flex",alignItems:"center",justifyContent:"center",fontSize:13,fontWeight:700,color:active?C.white:C.mutedDark,cursor:"pointer"}}>{DAY_LABELS[i]}</button>;
      })}
    </div>
  );
}

function StudentSearch({ students, selected, onAdd, noResultsSlot }) {
  const [query,setQuery]=useState("");
  const selectedIds=selected.map(x=>x.id);
  const results=query.trim().length>0?students.filter(s=>s.name.toLowerCase().includes(query.toLowerCase())&&!selectedIds.includes(s.id)):[];
  return (
    <div style={{marginBottom:12,position:"relative"}}>
      <div style={{position:"relative"}}>
        <input value={query} onChange={e=>setQuery(e.target.value)} placeholder="Buscar alumno..." style={{width:"100%",padding:"11px 36px 11px 14px",borderRadius:12,border:"1.5px solid "+C.border,fontSize:14,boxSizing:"border-box",background:C.bg,color:C.text,outline:"none"}}/>
        {query&&<button onClick={()=>setQuery("")} style={{position:"absolute",right:10,top:"50%",transform:"translateY(-50%)",background:"none",border:"none",cursor:"pointer",color:C.mutedDark,fontSize:18}}>×</button>}
      </div>
      {query.trim().length>0&&(
        <div style={{position:"absolute",top:"100%",left:0,right:0,background:C.white,borderRadius:12,border:"1.5px solid "+C.border,zIndex:50,overflow:"hidden",marginTop:4}}>
          {results.length===0?(noResultsSlot?noResultsSlot(query):<div style={{padding:"12px 14px",fontSize:13,color:C.mutedDark}}>No se encontraron alumnos</div>)
          :results.map(s=>(
            <div key={s.id} style={{display:"flex",alignItems:"center",gap:12,padding:"10px 14px",borderBottom:"1px solid "+C.border,cursor:"pointer"}} onClick={()=>{onAdd(s);setQuery("");}}>
              <div style={{width:34,height:34,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:11,fontWeight:700,color:C.white,flexShrink:0}}>{s.avatar}</div>
              <div style={{flex:1}}><div style={{fontWeight:600,fontSize:14,color:C.text}}>{s.name}</div></div>
              <div style={{background:C.blue2,borderRadius:8,padding:"5px 12px",color:C.white,fontSize:12,fontWeight:700}}>+ Agregar</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function NewClassModal({ onClose, onSave, students: initialStudents, dateLabel, onCreateStudent, prefill, courts=[], packages=[], onAddPackage, existingClasses=[] }) {
  const [title,setTitle]=useState(""); const [court,setCourt]=useState("");
  const [sel,setSel]=useState([]);
  const [startDate,setStartDate]=useState(prefill?.date||"");
  const [days,setDays]=useState([]);
  const [t1,setT1]=useState(prefill?.time||"08:00"); const [t2,setT2]=useState(prefill?.timeEnd||"09:00");
  const [showCreateStudent,setShowCreateStudent]=useState(false);
  const [showNewPackModal,setShowNewPackModal]=useState(false);
  const [pendingPackStudent,setPendingPackStudent]=useState(null);
  const [allStudents,setAllStudents]=useState(initialStudents);
  const iS={width:"100%",padding:"12px 14px",borderRadius:10,border:"1.5px solid "+C.border,fontSize:14,boxSizing:"border-box",background:C.blueL,color:C.text,outline:"none"};

  const mNShort=["Ene","Feb","Mar","Abr","May","Jun","Jul","Ago","Sep","Oct","Nov","Dic"];
  const wDShort=["Dom","Lun","Mar","Mié","Jue","Vie","Sáb"];

  // Render-scope (not just inside handleSave) so the inline error below the day picker can react
  // to every change in sel/days immediately — appearing/disappearing as the professor edits, never
  // waiting for a save attempt. True only once a real recurring obligation exists (any selected
  // student whose package isn't individual); an empty or individual-only selection never shows it.
  const hasCombo=sel.some(x=>{
    const pkg=packages.find(p=>String(p.id)===String(x.pack));
    return x.pack!=="individual"&&pkg?.type!=="individual"&&x.pack!=="";
  });

  const handleSave=()=>{
    if(!title||sel.length===0){alert("Agregá título y al menos un alumno.");return;}
    if(!startDate){alert("Agregá una fecha de inicio.");return;}
    // Centralized — never just days.length===0, which misses an array full of unrecognized
    // names/blanks (those would still pass a bare length check, then map to a Set containing
    // undefined that a while-loop-based generator could scan forever without ever matching).
    if(hasCombo&&!hasValidClassDays(days)){
      alert(NO_VALID_CLASS_DAYS_MESSAGE);return;
    }
    // No Expiration input anymore: individual/one-time classes get a
    // single occurrence on startDate (finalOccurrences stays empty,
    // same as when the removed field was left blank). Combo/mensual
    // with days selected still gets ~6 months of recurring occurrences
    // for the class itself (Agenda) — unchanged from before. Each
    // student's own package dates (projectedClassDates in
    // createNewClass) never depended on this and are unaffected.
    let finalOccurrences=[];
    if(hasCombo&&hasValidClassDays(days)){
      const dowSet=classDowSetFrom(days);
      const result=[];
      let cur=new Date(startDate+"T12:00:00");
      const end=new Date(new Date(startDate+"T12:00:00").setMonth(new Date(startDate+"T12:00:00").getMonth()+6));
      while(cur<=end&&result.length<200){
        if(dowSet.has(cur.getDay())){
          result.push(cur.getFullYear()+"-"+String(cur.getMonth()+1).padStart(2,"0")+"-"+String(cur.getDate()).padStart(2,"0"));
        }
        cur.setDate(cur.getDate()+1);
      }
      finalOccurrences=result;
    }
    const firstDate=finalOccurrences.length>0?finalOccurrences[0]:startDate||TODAY_DATE;
    const ok=onSave({title,court,studentData:sel,students:sel.map(x=>x.id),date:firstDate,time:t1,timeEnd:t2,days,startDate,occurrences:finalOccurrences});
    if(ok!==false) onClose();
  };

  const upd=(id,f,v)=>setSel(prev=>prev.map(x=>x.id===id?{...x,[f]:v}:x));
  const handleCreateStudent=(data)=>{
    const newS={id:Date.now(),...data};
    setAllStudents(prev=>[...prev,newS]);
    setSel(prev=>[...prev,{id:newS.id,pack:"",amount:"",paid:false}]);
    onCreateStudent&&onCreateStudent(newS);
    setShowCreateStudent(false);
  };

  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.55)",zIndex:500,display:"flex",alignItems:"flex-end"}}>
      <div style={{background:C.white,borderRadius:"24px 24px 0 0",width:"100%",maxHeight:"92%",boxSizing:"border-box",display:"flex",flexDirection:"column"}}>
      <div style={{padding:"24px 20px 20px",overflowY:"auto",minHeight:0,flex:"1 1 auto"}}>
        <div style={{fontWeight:900,fontSize:22,color:C.text,marginBottom:4}}>Nueva clase</div>
        <div style={{fontSize:14,color:C.mutedDark,marginBottom:20}}>{dateLabel}</div>

        <div style={{marginBottom:14,position:"relative"}}>
          <label style={{fontSize:13,color:C.blue,fontWeight:700,display:"block",marginBottom:6}}>Dale un nombre a la clase</label>
          <input value={title} onChange={e=>{setTitle(e.target.value);}} placeholder="Ej: Tenis - Mañana" style={iS} autoComplete="off"/>
          {title.length>=2&&(()=>{
            const suggestions=[...new Set((existingClasses||[]).map(c=>c.title))].filter(t=>t.toLowerCase().includes(title.toLowerCase())&&t.toLowerCase()!==title.toLowerCase());
            if(suggestions.length===0) return null;
            return (
              <div style={{position:"absolute",top:"100%",left:0,right:0,background:C.white,border:"1.5px solid "+C.border,borderRadius:12,boxShadow:"0 4px 16px rgba(0,0,0,0.12)",zIndex:10,maxHeight:150,overflowY:"auto",marginTop:4}}>
                {suggestions.slice(0,5).map((s,i)=>(
                  <div key={i} onClick={()=>setTitle(s)} style={{padding:"10px 14px",cursor:"pointer",fontSize:13,fontWeight:600,color:C.text,borderBottom:i<suggestions.length-1?"1px solid "+C.border:"none"}}>
                    {s}
                  </div>
                ))}
              </div>
            );
          })()}
        </div>

        <div style={{marginBottom:14}}>
          <label style={{fontSize:12,color:C.blue,fontWeight:700,display:"block",marginBottom:6}}>Selecciona la fecha de inicio</label>
          <input type="date" value={startDate} onChange={e=>setStartDate(e.target.value)} style={iS}/>
        </div>

        <div style={{marginBottom:14}}>
          <label style={{fontSize:12,color:C.blue,fontWeight:700,display:"block",marginBottom:8}}>Selecciona los días</label>
          <DayPicker value={days} onChange={setDays}/>
          {hasCombo&&!hasValidClassDays(days)&&(
            <div role="alert" aria-live="polite" style={{color:"#C62828",fontSize:12,fontWeight:700,marginTop:8}}>{NO_VALID_CLASS_DAYS_MESSAGE}</div>
          )}
        </div>

        <div style={{display:"flex",gap:12,marginBottom:14}}>
          <div style={{flex:1}}><label style={{fontSize:12,color:C.blue,fontWeight:700,display:"block",marginBottom:6}}>Desde</label><TimePicker value={t1} onChange={setT1} style={{...iS,padding:"10px 8px"}}/></div>
          <div style={{flex:1}}><label style={{fontSize:12,color:C.blue,fontWeight:700,display:"block",marginBottom:6}}>Hasta</label><TimePicker value={t2} onChange={setT2} style={{...iS,padding:"10px 8px"}}/></div>
        </div>

        {/* Cancha */}
        <div style={{marginBottom:14}}>
          <label style={{fontSize:13,color:C.blue,fontWeight:700,display:"block",marginBottom:6}}>Selecciona la cancha</label>
          <input value={court} onChange={e=>setCourt(e.target.value)} placeholder="Ej: Cancha A" style={iS}/>
          {courts.length>0&&<div style={{display:"flex",flexWrap:"wrap",gap:6,marginTop:8}}>
            {courts.map(c=><button key={c.id} onClick={()=>setCourt(c.name)} style={{padding:"4px 12px",borderRadius:20,border:"1.5px solid "+(court===c.name?C.blue2:C.border),background:court===c.name?C.blueL:C.white,color:court===c.name?C.blue2:C.mutedDark,fontSize:12,cursor:"pointer",fontWeight:600}}>{c.name}{c.city?" · "+c.city:""}</button>)}
          </div>}
        </div>

        <div style={{marginBottom:14}}>
          <label style={{fontSize:13,color:C.blue,fontWeight:700,display:"block",marginBottom:8}}>Agrega alumnos a tu clase</label>
          <button onClick={()=>setShowCreateStudent(true)} style={{width:"100%",padding:"13px",borderRadius:12,border:"none",background:"linear-gradient(135deg,#52C048,#65CE5A)",color:C.white,fontSize:14,cursor:"pointer",fontWeight:800,letterSpacing:0.3,marginBottom:10}}>+ Agregar alumno nuevo</button>
          <StudentSearch students={allStudents} selected={sel} onAdd={(s)=>setSel(prev=>[...prev,{id:s.id,pack:"",packId:"",amount:"",paid:false}])}/>
          {sel.map(sd=>{
            const s=allStudents.find(x=>x.id===sd.id); if(!s) return null;
            return (
              <div key={s.id} style={{borderRadius:14,border:"1.5px solid "+C.blue2,background:C.blueL,marginBottom:10,overflow:"hidden"}}>
                <div style={{display:"flex",alignItems:"center",gap:12,padding:"10px 12px"}}>
                  <div style={{width:34,height:34,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:11,fontWeight:700,color:C.white,flexShrink:0}}>{s.avatar}</div>
                  <div style={{flex:1}}><div style={{fontWeight:600,fontSize:14,color:C.text}}>{s.name}</div></div>
                  <button onClick={()=>setSel(prev=>prev.filter(x=>x.id!==s.id))} style={{background:"#FFEBEE",border:"none",borderRadius:"50%",width:28,height:28,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#C62828" strokeWidth="3" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                  </button>
                </div>
                <div style={{padding:"0 12px 12px",background:C.white,borderTop:"1px solid "+C.border}}>
                  {/* Monto + Paquete row */}
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginTop:10,marginBottom:10}}>
                    <div>
                      <label style={{fontSize:11,color:C.blue2,fontWeight:700,display:"block",marginBottom:4}}>MONTO ({getCUR()})</label>
                      <MoneyInput value={parseInt(sd.amount)||0} onChange={v=>upd(s.id,"amount",v)} placeholder="0" style={{width:"100%",padding:"10px 12px",borderRadius:10,border:"1.5px solid "+C.border,fontSize:13,boxSizing:"border-box",background:C.bg,color:C.text,outline:"none"}}/>
                    </div>
                    <div>
                      <label style={{fontSize:11,color:C.blue2,fontWeight:700,display:"block",marginBottom:4}}>PAQUETE <span style={{fontSize:9,color:C.mutedDark,fontWeight:500}}>(opcional)</span></label>
                      <select value={sd.packId||""} onChange={e=>{
                        const val=e.target.value;
                        if(val==="otro"){setPendingPackStudent(s.id);setShowNewPackModal(true);return;}
                        if(!val){upd(s.id,"packId","");upd(s.id,"pack","");return;}
                        const pkg=packages.find(p=>String(p.id)===val);
                        if(pkg){
                          upd(s.id,"packId",val);
                          upd(s.id,"pack",pkg.type==="mensual"?"mensual":pkg.type==="individual"?"individual":String(pkg.qty||""));
                          upd(s.id,"amount",pkg.price||0);
                        }
                      }} style={{width:"100%",padding:"10px 8px",borderRadius:10,border:"1.5px solid "+C.border,fontSize:13,boxSizing:"border-box",background:C.bg,color:C.text,outline:"none",cursor:"pointer"}}>
                        <option value="">Elegir paquete</option>
                        {packages.map(p=>(
                          <option key={p.id} value={String(p.id)}>{p.name}</option>
                        ))}
                        <option value="otro">✏️ Crear nuevo pago...</option>
                      </select>
                      {sd.pack==="otro"&&<div style={{fontSize:11,color:C.mutedDark,marginTop:4}}>Creá el paquete en Settings y volvé a elegirlo</div>}
                    </div>
                  </div>
                  {/* No need to show # de clases - already in package */}
                  {/* Guardar pago + Pago efectuado */}
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
                    {sd.pack==="mensual"?(
                      <div>
                        <label style={{fontSize:11,color:C.blue2,fontWeight:700,display:"block",marginBottom:6}}>DÍA DE COBRO MENSUAL</label>
                        <DayOfMonthInput value={sd.cobroDia||(sd.payDate?parseInt(sd.payDate.split("-")[2]):new Date().getDate())} onChange={n=>upd(s.id,"cobroDia",n)} style={{width:"100%",padding:"8px 10px",borderRadius:10,border:"1.5px solid "+C.border,fontSize:12,boxSizing:"border-box",background:C.bg,color:C.text,outline:"none"}}/>
                        <div style={{fontSize:10,color:C.mutedDark,marginTop:3}}>El cobro se genera cada mes en este día</div>
                      </div>
                    ):<div/>}
                    <div>
                      <label style={{fontSize:11,color:C.blue2,fontWeight:700,display:"block",marginBottom:6}}>PAGO EFECTUADO</label>
                      <div style={{display:"flex",gap:12}}>
                        {[true,false].map(v=>(
                          <div key={String(v)} onClick={()=>upd(s.id,"paid",v)} style={{display:"flex",alignItems:"center",gap:5,cursor:"pointer"}}>
                            <div style={{width:20,height:20,borderRadius:"50%",background:sd.paid===v?"linear-gradient(135deg,#0D1B4B,#1A3DB5)":C.blueL,border:"2px solid "+(sd.paid===v?C.blue2:C.border),display:"flex",alignItems:"center",justifyContent:"center"}}>{sd.paid===v&&<div style={{width:7,height:7,borderRadius:"50%",background:C.white}}></div>}</div>
                            <span style={{fontSize:12,fontWeight:sd.paid===v?700:500,color:sd.paid===v?C.blue2:C.mutedDark}}>{v?"✓ Sí":"✗ No"}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
      <div style={{flexShrink:0,display:"flex",gap:12,padding:"16px 20px calc(16px + env(safe-area-inset-bottom,0px))",borderTop:"1px solid "+C.border,background:C.white}}>
        <button onClick={onClose} style={{flex:1,padding:"15px",borderRadius:14,border:"1.5px solid "+C.border,background:C.white,cursor:"pointer",fontSize:15,color:C.mutedDark,fontWeight:700}}>Cancelar</button>
        <button onClick={handleSave} style={{flex:1,padding:"15px",borderRadius:14,border:"none",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",color:C.white,cursor:"pointer",fontSize:15,fontWeight:800}}>Crear clase</button>
      </div>
      </div>
      {showCreateStudent&&<NewStudentModal onClose={()=>setShowCreateStudent(false)} onSave={handleCreateStudent}/>}
      {showNewPackModal&&<NewPackageModal onClose={()=>{setShowNewPackModal(false);setPendingPackStudent(null);}} onSave={(pkg)=>{
        // Add to packages list
        if(onAddPackage) onAddPackage(pkg);
        // Auto-select for the student who triggered it
        if(pendingPackStudent){
          upd(pendingPackStudent,"packId",String(pkg.id));
          upd(pendingPackStudent,"pack",pkg.type==="mensual"?"mensual":pkg.type==="individual"?"individual":String(pkg.qty||""));
          upd(pendingPackStudent,"amount",pkg.price||0);
        }
        setShowNewPackModal(false);
        setPendingPackStudent(null);
      }}/>}
    </div>
  );
}

function NewStudentModal({ onClose, onSave }) {
  const [name,setName]=useState("");
  const [phone,setPhone]=useState(""); const [email,setEmail]=useState("");
  const [photo,setPhoto]=useState(null);
  const iS={width:"100%",padding:"14px 16px",borderRadius:12,border:"none",fontSize:14,boxSizing:"border-box",background:C.blueL,color:C.text,outline:"none"};
  const initials=name.trim().split(" ").filter(Boolean).slice(0,2).map(w=>w[0]).join("").toUpperCase()||"?";
  const handlePhoto=(e)=>handlePhotoFile(e,setPhoto);
  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.55)",zIndex:500,display:"flex",alignItems:"flex-end"}}>
      <div style={{background:C.white,borderRadius:"24px 24px 0 0",padding:"24px 20px",paddingBottom:"calc(140px + env(safe-area-inset-bottom, 34px))",width:"100%",maxHeight:"90vh",overflowY:"auto",boxSizing:"border-box"}}>
        <div style={{fontWeight:900,fontSize:22,color:C.text,marginBottom:20}}>Nuevo Alumno</div>
        <div style={{textAlign:"center",marginBottom:24}}>
          <div style={{position:"relative",width:88,height:88,margin:"0 auto"}}>
            {photo
              ?<img src={photo} style={{width:88,height:88,borderRadius:"50%",objectFit:"cover",border:"3px solid "+C.blue2}}/>
              :<div style={{width:88,height:88,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:28,fontWeight:800,color:C.white}}>{initials}</div>
            }
            <label htmlFor="newAvInput" style={{position:"absolute",bottom:0,right:0,width:28,height:28,borderRadius:"50%",background:C.blue2,border:"2px solid "+C.white,display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer"}}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={C.white} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/><circle cx="12" cy="13" r="4"/></svg>
            </label>
            <input id="newAvInput" type="file" accept="image/*" style={{display:"none"}} onChange={handlePhoto}/>
          </div>
          <div style={{fontSize:12,color:C.mutedDark,marginTop:8}}>Tocá la cámara para subir foto</div>
        </div>
        {[{l:"Nombre *",v:name,s:setName,p:"Ej: Martina López"},{l:"Teléfono",v:phone,s:setPhone,p:"0981 123 456"},{l:"Email",v:email,s:setEmail,p:"alumno@correo.com"}].map(f=>(
          <div key={f.l} style={{marginBottom:14}}><label style={{fontSize:13,color:C.blue,fontWeight:700,display:"block",marginBottom:6}}>{f.l}</label><input value={f.v} onChange={e=>f.s(e.target.value)} placeholder={f.p} style={iS}/></div>
        ))}
        <div style={{display:"flex",gap:12,marginTop:8}}>
          <button onClick={onClose} style={{flex:1,padding:"15px",borderRadius:14,border:"1.5px solid "+C.border,background:C.white,cursor:"pointer",fontSize:15,color:C.mutedDark,fontWeight:700}}>Cancelar</button>
          <button onClick={()=>{if(!name.trim()){alert("El nombre es obligatorio.");return;}const init=name.split(" ").slice(0,2).map(w=>w[0]).join("").toUpperCase();onSave({name,phone,email,photo,avatar:init,status:"active",combos:[]});onClose();}} style={{flex:1,padding:"15px",borderRadius:14,border:"none",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",color:C.white,cursor:"pointer",fontSize:15,fontWeight:800}}>Crear Alumno</button>
        </div>
      </div>
    </div>
  );
}

function Dashboard({ students, classes, onNavigate, onNewClass, onNewStudent, onInvite, expenses=[], coachProfile={}, onRefresh }) {
  const now=new Date();
  const curMonth=now.getMonth();
  const curYear=now.getFullYear();
  // Real income from this month's expenses
  const monthExpenses=expenses.filter(e=>{
    const d=new Date(e.date+"T12:00:00");
    return d.getMonth()===curMonth&&d.getFullYear()===curYear;
  });
  const income=monthExpenses.filter(e=>e.type==="ingreso"&&countsInFinancialTotals(e)).reduce((a,b)=>a+b.amount,0);
  const exp=monthExpenses.filter(e=>e.type==="gasto"&&countsInFinancialTotals(e)).reduce((a,b)=>a+b.amount,0);
  // Cobros alerts - students with unpaid combos
  // Combo/Individual debt and Mensual debt are independent domains — neither may hide
  // the other (hasAnyDeuda), unlike getRem's single-number contract. An inactive alumno must
  // never resurface here just for having a debt — same central exclusion Cobros itself applies.
  const cobrosAlerts=students.filter(s=>{if(s.suspended||!isStudentActive(s))return false;return hasAnyDeuda(s,classes);});
  // Combos that just completed and need renewal (new combo created but unpaid) — also a
  // payment-collection prompt, so it gets the same inactive exclusion as cobrosAlerts above.
  const comboRenewalAlerts=students.filter(s=>{
    if(!isStudentActive(s)) return false;
    const combos=s.combos||[];
    if(combos.length===0) return false;
    const last=combos[combos.length-1];
    if(!last||!last.total||last.total<=0) return false;
    // Same "combo truly closed" definition isComboClosed already uses elsewhere —
    // fully paid AND every slot fulfilled (a reprogrammed slot by its rescheduledTo,
    // a pending reprogramming without a date yet never counts as fulfilled).
    const myClasses=classes.filter(c=>c.students&&c.students.includes(s.id));
    return isComboClosed(last,myClasses,s.id);
  });

  // A mensual student never contributes an ausente_reprog-based alert below — mensual has no individual
  // makeup concept (attendanceCycleFor/AttModal only ever save Presente/Ausente for them going forward);
  // this also reinterprets any PRE-EXISTING historical ausente_reprog entry on a mensual student the same
  // way, with no mass migration needed. Combo/individual students are completely unaffected.
  const isMensualForClass=(sid,c)=>{
    const st=students.find(s=>s.id===sid);
    const combo=resolveStudentComboForClass(st,c._seriesId||c.id,c.date);
    return !!(combo&&combo.packType==="mensual");
  };
  // Classes that need rescheduling: ausente_reprog OR cancelled (but not already rescheduled)
  const reprogAlerts=[
    // Classes marked as "A Reprogramar" (cancelled_reprog without date)
    // Only chains whose terminal really has no destination: a step whose terminal is paused (or
    // already replaced by a resume) or cancelled is history, read from the same per-card status.
    ...classes.filter(c=>c.cancelled&&c.cancelType==="cancelled_reprog"&&!c.rescheduledTo&&!c.deletedOccurrence&&!resolveAgendaCardStatus(c,students,classes,TODAY_DATE).reprogSettledTo).map(c=>({
      cls:c,reason:"a_reprogramar",students:(c.students||[]).map(id=>students.find(s=>s.id===id)).filter(Boolean)
    })).filter(x=>x.students.length>0),
    // Ausente-reprog: student marked as needing reschedule from attendance — mensual students excluded.
    ...classes.filter(c=>{
      if(c.cancelled) return false;
      return (c.attendanceLog||[]).some(e=>(e.ausente_reprog||[]).some(sid=>!isMensualForClass(sid,c)));
    }).map(c=>{
      const log=(c.attendanceLog||[]).find(e=>(e.ausente_reprog||[]).some(sid=>!isMensualForClass(sid,c)));
      const nonMensualIds=(log?.ausente_reprog||[]).filter(sid=>!isMensualForClass(sid,c));
      return {cls:c,reason:"reprog",students:nonMensualIds.map(id=>students.find(s=>s.id===id)).filter(Boolean)};
    }).filter(x=>x.students.length>0),
    // Stage 2.1: an advance notice Ausente – No dada shows here only once that class has happened (never before), unless
    // the day's attendance already decides the student (then the entry above does); paused, cancelled or reprogrammed
    // dates and mensual students excluded.
    ...classes.filter(c=>!c.cancelled&&!(c.paused||c.cancelType==="paused")&&isClassDone(c.date,c.timeEnd||"23:59")).map(c=>{
      const ids=pendingNoticeStudentIds(c).filter(sid=>!isMensualForClass(sid,c));
      return {cls:c,reason:"reprog",students:ids.map(id=>students.find(s=>s.id===id)).filter(Boolean)};
    }).filter(x=>x.students.length>0),
  ];
  // Paused packages alert
  // The count is the ACTIVE pauses of the student's contractual slots (the same figure Cobros
  // shows), never the raw dateCancellations entries: an orphan paused date that belongs to no
  // combo.dates, or a pause already compensated by a resume, must not inflate it.
  const pauseAlerts=[];
  const seenPaused=new Set();
  const countersByStudent=new Map();
  classes.filter(c=>c.paused||c.cancelType==="paused").forEach(c=>{
    (c.students||[]).forEach(sid=>{
      const seriesKey=c._seriesId||c.id;
      const key=sid+"_"+seriesKey;
      if(seenPaused.has(key)) return;
      seenPaused.add(key);
      const st=students.find(s=>s.id===sid);
      if(!st) return;
      if(!countersByStudent.has(sid)) countersByStudent.set(sid,getAccountCounters(st,classes).pausadasBySource);
      const bySource=countersByStudent.get(sid);
      const pausedCount=bySource[String(seriesKey)]||bySource["undefined"]||0;
      if(pausedCount>0) pauseAlerts.push({student:st,cls:c,pausedCount});
    });
  });
  // Mensual mora alerts — the same mensual obligation Cobros and the export show
  // (getVisibleMensualEntitlement: newest modern, else newest legacy), never the first mensual combo
  // in the array. Legacy has no mensualidades[] to evaluate, so it never alerts here (unchanged), and
  // an inactive alumno never alerts — same exclusion cobrosAlerts applies.
  const mensualAlerts=[];
  students.forEach(s=>{
    if(!isStudentActive(s)) return;
    const mc=getVisibleMensualEntitlement(s);
    if(!isModernMensual(mc)) return;
    const est=getMensualEstado(mc);
    if(est.mora>0){
      // Calculate days overdue from the oldest mora mensualidad
      const oldestMora=est.mensualidades.find(m=>m.estado==="mora");
      let diasV=0;
      if(oldestMora){
        const venc=new Date(oldestMora.fechaVencimiento+"T12:00:00");
        const hoy=new Date(TODAY_DATE+"T12:00:00");
        diasV=Math.floor((hoy-venc)/(1000*60*60*24));
      }
      mensualAlerts.push({student:s,mora:est.mora,pendiente:est.pendiente,diasVencidos:diasV});
    }
    else if(est.pendiente>0) mensualAlerts.push({student:s,mora:0,pendiente:est.pendiente,diasVencidos:0});
  });
  const todayC=classes.filter(c=>c.date===TODAY_DATE&&!c.cancelled&&!c.deletedOccurrence&&!isClassDone(c.date,c.timeEnd));
  const mN=["Enero","Febrero","Marzo","Abril","Mayo","Junio","Julio","Agosto","Septiembre","Octubre","Noviembre","Diciembre"];
  const todayLabel=new Date(TODAY_DATE+"T12:00:00").getDate()+" de "+mN[new Date(TODAY_DATE+"T12:00:00").getMonth()];
  return (
    <PullRefresh onRefresh={onRefresh||(() => {})} style={{flex:1,overflowY:"auto",background:C.bg,display:"flex",flexDirection:"column"}}>
      <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"16px 16px 32px",flexShrink:0}}>
        <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:20}}>
          <div style={{width:46,height:46,borderRadius:"50%",background:C.whiteA,border:"2px solid "+C.whiteB,display:"flex",alignItems:"center",justifyContent:"center",fontSize:16,fontWeight:800,color:C.white,overflow:"hidden",flexShrink:0}}>
            {coachProfile.photo?<img src={coachProfile.photo} style={{width:46,height:46,objectFit:"cover"}}/>:(coachProfile.name||"C")[0].toUpperCase()}
          </div>
          <div><div style={{fontSize:12,color:C.muted}}>Bienvenido</div><div style={{fontSize:18,fontWeight:700,color:C.white}}>{coachProfile.name||"Coach"}</div></div>
          <div style={{marginLeft:"auto",background:C.whiteA,borderRadius:20,padding:"4px 12px",fontSize:12,color:C.white}}>{filterActiveStudents(students).length+" activos"}</div>
        </div>
        <div style={{background:C.whiteA,borderRadius:16,padding:"16px"}}>
          <div style={{fontSize:12,color:C.muted,marginBottom:4}}>Balance del mes · {mN[curMonth]+" "+curYear}</div>
          <div style={{fontSize:28,fontWeight:800,color:C.white,marginBottom:12}}>{fmtMoneyShort(income-exp)}</div>
          <div style={{display:"flex",gap:16,flexWrap:"wrap"}}>
            <div><div style={{fontSize:11,color:C.muted}}>INGRESOS</div><div style={{fontSize:15,fontWeight:700,color:"#A5D6A7"}}>{income>0?fmtMoneyShort(income):"—"}</div></div>
            <div style={{width:1,background:C.whiteB}}></div>
            <div><div style={{fontSize:11,color:C.muted}}>GASTOS</div><div style={{fontSize:15,fontWeight:700,color:"#EF9A9A"}}>{exp>0?fmtMoneyShort(exp):"—"}</div></div>
            <div style={{width:1,background:C.whiteB}}></div>
            <div><div style={{fontSize:11,color:C.muted}}>A COBRAR</div><div style={{fontSize:15,fontWeight:700,color:"#FFF59D"}}>{cobrosAlerts.length>0?cobrosAlerts.length+" alumnos":"✓ Al día"}</div></div>
            <div style={{width:1,background:C.whiteB}}></div>
            <div><div style={{fontSize:11,color:C.muted}}>CLASES DADAS</div><div style={{fontSize:15,fontWeight:700,color:"#90CAF9"}}>{(()=>{
              const monthStr=String(curYear)+"-"+String(curMonth+1).padStart(2,"0");
              const doneDates=new Set();
              classes.forEach(cls=>{
                // Past classes default = realizada
                if(cls.date&&cls.date.startsWith(monthStr)&&cls.date<=TODAY_DATE&&!cls.cancelled){
                  // Check if marked as ausente_reprog (not given)
                  const log=(cls.attendanceLog||[]).find(e=>e.date===cls.date);
                  const allReprog=log&&(cls.students||[]).every(sid=>(log.ausente_reprog||[]).includes(sid));
                  if(!allReprog) doneDates.add(cls.date+"|"+cls.id);
                }
                // Also count attendance log entries from this month
                (cls.attendanceLog||[]).forEach(e=>{
                  if(e.date&&e.date.startsWith(monthStr)&&e.date<=TODAY_DATE&&((e.present||[]).length>0||(e.ausente_dada||[]).length>0)){
                    doneDates.add(e.date+"|"+cls.id);
                  }
                });
              });
              return doneDates.size+" clases";
            })()}</div></div>
          </div>
        </div>
      </div>
      <div style={{padding:16,marginTop:-16}}>
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:10,marginBottom:20,marginTop:8}}>
          {[
            {label:"CREAR\nNUEVA CLASE",action:onNewClass,icon:<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke={C.white} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="17" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="12" y1="15" x2="12" y2="19"/><line x1="10" y1="17" x2="14" y2="17"/></svg>,color:"linear-gradient(160deg,#3AAD35,#65CE5A)"},
            {label:"VER\nCOBROS",action:()=>onNavigate("cobros"),icon:<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke={C.white} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="6" width="20" height="14" rx="2"/><path d="M2 10h20"/><circle cx="12" cy="15" r="2"/></svg>,color:"linear-gradient(160deg,#3AAD35,#65CE5A)"},
            {label:"INVITAR\nALUMNOS",action:onInvite,icon:<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke={C.white} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12v8a2 2 0 002 2h12a2 2 0 002-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg>,color:"linear-gradient(160deg,#3AAD35,#65CE5A)"},
          ].map((s,i)=>(
            <div key={i} onClick={s.action} style={{background:s.color||"linear-gradient(135deg,#0D1B4B,#1A3DB5)",borderRadius:20,padding:"20px 8px 16px",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:10,cursor:"pointer",minHeight:110,boxShadow:"0 6px 18px rgba(0,0,0,0.15)"}}>
              {s.icon}
              <span style={{fontSize:11,fontWeight:800,color:C.white,textAlign:"center",lineHeight:1.4,whiteSpace:"pre-line",letterSpacing:0.5}}>{s.label}</span>
            </div>
          ))}
        </div>

        {/* Mensual mora alerts */}
        {mensualAlerts.filter(a=>a.mora>0).length>0&&(
          <div style={{marginTop:8,marginBottom:8}}>
            <div style={{fontSize:13,fontWeight:800,color:C.text,marginBottom:10}}>💰 Pagos mensuales vencidos</div>
            {mensualAlerts.filter(a=>a.mora>0).slice(0,4).map(({student:st,mora:mr,diasVencidos:dv},i)=>(
              <div key={i} onClick={()=>onNavigate("cobros")} style={{background:"#FFEBEE",border:"1.5px solid #EF9A9A",borderRadius:12,padding:"10px 14px",marginBottom:8,display:"flex",alignItems:"center",gap:10,cursor:"pointer"}}>
                <div style={{width:36,height:36,borderRadius:12,background:"linear-gradient(135deg,#C62828,#E53935)",display:"flex",alignItems:"center",justifyContent:"center",fontSize:16,color:"#fff",flexShrink:0}}>💰</div>
                <div style={{flex:1}}>
                  <div style={{fontSize:13,fontWeight:700,color:C.text}}>{st.name}</div>
                  <div style={{fontSize:11,color:"#C62828",fontWeight:600}}>{dv} {dv===1?"día vencido":"días vencidos"}</div>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Clases de hoy */}
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:10}}>
          <div style={{fontSize:13,fontWeight:800,color:C.text}}>📅 Clases de hoy · {todayLabel}</div>
          <button onClick={()=>onNavigate("agenda")} style={{background:"none",border:"none",cursor:"pointer",fontSize:12,color:C.blue2,fontWeight:700}}>Ver agenda →</button>
        </div>
        {todayC.length===0&&<WhiteCard style={{marginBottom:16}}><div style={{textAlign:"center",color:C.mutedDark,fontSize:13}}>Sin clases hoy</div></WhiteCard>}
        {todayC.slice(0,4).map(c=>(
          <WhiteCard key={c.id} style={{marginBottom:8}}>
            <div style={{display:"flex",alignItems:"center",gap:12}}>
              <div style={{background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",borderRadius:10,padding:"8px 10px",textAlign:"center",flexShrink:0}}>
                <div style={{fontSize:13,fontWeight:800,color:C.white}}>{c.time}</div>
              </div>
              <div style={{flex:1}}>
                <div style={{fontWeight:700,fontSize:14,color:C.text}}>{c.title}{c.cancelled&&c.cancelType==="cancelled"?" (Cancelada)":c.cancelled&&c.cancelType==="cancelled_reprog"&&c.rescheduledTo?" (Reprogramada)":c.cancelled&&c.cancelType==="cancelled_reprog"?" (A Reprogramar)":""}</div>
                <div style={{fontSize:12,color:C.mutedDark}}>{c.court+" · "+c.students.length+" alumno"+(c.students.length>1?"s":"")}</div>
              </div>
              <div style={{display:"flex",flexWrap:"wrap",gap:3,maxWidth:80,justifyContent:"flex-end"}}>
                {c.days.map(d=><span key={d} style={{fontSize:9,padding:"2px 5px",borderRadius:10,background:C.blueL,color:C.blue2,fontWeight:600}}>{d}</span>)}
              </div>
            </div>
          </WhiteCard>
        ))}
        {todayC.length>4&&<button onClick={()=>onNavigate("agenda")} style={{width:"100%",padding:"10px",borderRadius:12,border:"1.5px solid "+C.blue2,background:C.blueL,color:C.blue2,fontSize:13,cursor:"pointer",fontWeight:700,marginBottom:8}}>Ver {todayC.length-4} clases más →</button>}

        {/* Clases a reprogramar */}
        {reprogAlerts.length>0&&(
          <div style={{marginTop:8,marginBottom:8}}>
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:10}}>
              <div style={{fontSize:13,fontWeight:800,color:C.text}}>⛔↩ Clases a reprogramar</div>
              <button onClick={()=>onNavigate("agenda")} style={{background:"none",border:"none",cursor:"pointer",fontSize:12,color:C.blue2,fontWeight:700}}>Ver agenda →</button>
            </div>
            {reprogAlerts.slice(0,4).map(({cls,reason,students:sts},i)=>{
              // Stage 2.1 review: an INDIVIDUAL absence (someone else took that class) stays visible but never opens the
              // class-level Reprogramar flow (it would move everyone's class); only a whole-class absence or a class "A
              // reprogramar" does, as before.
              const individual=reason==="reprog"&&!isWholeClassAbsence(cls,students.map(x=>x.id));
              return (
              <div key={i} onClick={()=>{if(individual){alert(individualRecoveryMessage(sts.map(x=>x.name.split(" ")[0])));return;}onNavigate("agenda",{reprog:cls});}} style={{background:reason==="a_reprogramar"?"#E3F2FD":"#E8EAF6",border:"1.5px solid "+(reason==="a_reprogramar"?"#90CAF9":"#9FA8DA"),borderRadius:12,padding:"10px 14px",marginBottom:8,display:"flex",alignItems:"center",gap:10,cursor:"pointer"}}>
                <div style={{width:36,height:36,borderRadius:12,background:reason==="a_reprogramar"?"linear-gradient(135deg,#1565C0,#42A5F5)":"linear-gradient(135deg,#3949AB,#5C6BC0)",display:"flex",alignItems:"center",justifyContent:"center",fontSize:16,color:"#fff",flexShrink:0}}>{reason==="a_reprogramar"?"🕐":"↩"}</div>
                <div style={{flex:1}}>
                  <div style={{fontSize:13,fontWeight:700,color:C.text}}>{cls.title}</div>
                  <div style={{fontSize:11,color:reason==="a_reprogramar"?"#1565C0":"#3949AB",fontWeight:600}}>
                    {reason==="a_reprogramar"?"A reprogramar":individual?"Recuperación individual pendiente":"A reprogramar (asistencia)"} · {sts.map(s=>s.name.split(" ")[0]).join(", ")} · {fmtDate(cls.date)}
                  </div>
                </div>
              </div>
              );
            })}
            {reprogAlerts.length>4&&<div style={{fontSize:12,color:C.mutedDark,textAlign:"center",marginBottom:4}}>+{reprogAlerts.length-4} más</div>}
          </div>
        )}

        {/* Paused packages alert */}
        {pauseAlerts.length>0&&(
          <div style={{marginTop:8,marginBottom:8}}>
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:10}}>
              <div style={{fontSize:13,fontWeight:800,color:C.text}}>⏸ Paquetes pausados</div>
              <button onClick={()=>onNavigate("agenda")} style={{background:"none",border:"none",cursor:"pointer",fontSize:12,color:C.blue2,fontWeight:600}}>Ver agenda →</button>
            </div>
            {pauseAlerts.slice(0,4).map(({student:st,cls:pc,pausedCount:pCnt},i)=>(
              <div key={i} onClick={()=>onNavigate("cobros")} style={{background:"#FFF3E0",border:"1.5px solid #FFB74D",borderRadius:12,padding:"10px 14px",marginBottom:8,display:"flex",alignItems:"center",gap:10,cursor:"pointer"}}>
                <div style={{width:36,height:36,borderRadius:12,background:"linear-gradient(135deg,#E65100,#FF8F00)",display:"flex",alignItems:"center",justifyContent:"center",fontSize:16,color:"#fff",flexShrink:0}}>⏸</div>
                <div style={{flex:1}}>
                  <div style={{fontSize:13,fontWeight:700,color:C.text}}>{st.name}</div>
                  <div style={{fontSize:11,color:"#E65100",fontWeight:600}}>{pCnt} clases pausadas · {pc.title}</div>
                </div>
              </div>
            ))}
            {pauseAlerts.length>4&&<div style={{fontSize:12,color:C.mutedDark,textAlign:"center",marginBottom:4}}>+{pauseAlerts.length-4} más</div>}
          </div>
        )}

        {/* Combo renovacion alerts */}
        {comboRenewalAlerts.length>0&&(
          <div style={{marginBottom:8}}>
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:10}}>
              <div style={{fontSize:13,fontWeight:800,color:C.text}}>🔄 Combos a renovar</div>
              <button onClick={()=>onNavigate("cobros")} style={{background:"none",border:"none",cursor:"pointer",fontSize:12,color:C.blue2,fontWeight:700}}>Ver cobros →</button>
            </div>
            {comboRenewalAlerts.slice(0,3).map((s,i)=>{
              const last=s.combos[s.combos.length-1];
              return (
                <div key={i} onClick={()=>onNavigate("cobros")} style={{background:"#E8F5E9",border:"1.5px solid #A5D6A7",borderRadius:12,padding:"10px 14px",marginBottom:8,display:"flex",alignItems:"center",gap:10,cursor:"pointer"}}>
                  <div style={{width:36,height:36,borderRadius:"50%",background:"linear-gradient(135deg,#2E7D32,#43A047)",display:"flex",alignItems:"center",justifyContent:"center",fontSize:13,fontWeight:800,color:"#fff",flexShrink:0}}>{s.avatar[0]}</div>
                  <div style={{flex:1}}>
                    <div style={{fontSize:13,fontWeight:700,color:C.text}}>{s.name}</div>
                    <div style={{fontSize:11,color:"#2E7D32",fontWeight:600}}>Combo de {last?.total} clases terminado · Renovar combo</div>
                  </div>
                  <div style={{fontSize:20,fontWeight:900,color:"#2E7D32"}}>{last?.total}</div>
                </div>
              );
            })}
            {comboRenewalAlerts.length>3&&<div style={{fontSize:12,color:C.mutedDark,textAlign:"center",marginBottom:4}}>+{comboRenewalAlerts.length-3} más</div>}
          </div>
        )}

        {/* Alertas cobros */}
        {cobrosAlerts.length>0&&(
          <div style={{marginTop:8}}>
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:10}}>
              <div style={{fontSize:13,fontWeight:800,color:C.text}}>⚠️ Cobros pendientes</div>
              <button onClick={()=>onNavigate("cobros")} style={{background:"none",border:"none",cursor:"pointer",fontSize:12,color:C.blue2,fontWeight:700}}>Ver cobros →</button>
            </div>
            {cobrosAlerts.slice(0,4).map(s=>{
              const r=getRem(s,classes);
              const combo=getCombo(s);
              const count=r<0?Math.abs(r):combo?.total||0;
              return (
                <div key={s.id} onClick={()=>onNavigate("cobros")} style={{background:"#FFF3E0",border:"1.5px solid #FFB74D",borderRadius:12,padding:"10px 14px",marginBottom:8,display:"flex",alignItems:"center",gap:10,cursor:"pointer"}}>
                  <div style={{width:36,height:36,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:11,fontWeight:700,color:C.white,flexShrink:0}}>{s.avatar}</div>
                  <div style={{flex:1}}>
                    <div style={{fontSize:13,fontWeight:700,color:C.text}}>{s.name}</div>
                    <div style={{fontSize:11,color:"#E65100",fontWeight:600}}>{count+" clase"+(count>1?"s":"")+" a cobrar"}</div>
                  </div>
                  <span style={{fontSize:20,fontWeight:900,color:"#E65100"}}>{count}</span>
                </div>
              );
            })}
            {cobrosAlerts.length>4&&<button onClick={()=>onNavigate("cobros")} style={{width:"100%",padding:"10px",borderRadius:12,border:"1.5px solid #FFB74D",background:"#FFF3E0",color:"#E65100",fontSize:13,cursor:"pointer",fontWeight:700}}>Ver {cobrosAlerts.length-4} más →</button>}
          </div>
        )}
      </div>
    </PullRefresh>
  );
}

function Students({ students, onAdd, onUpdate, onAddStudentDirect, onDelete, onChat, classes=[], onInvite, userId, onInviteStudent, onRefresh, families=[], setFamilies, getLatestClasses, getLatestStudents }) {
  const [f,setF]=useState("all");
  // Independent of f (Todos/Familias/Solo alumnos) — vista inicial Activos.
  const [statusFilter,setStatusFilter]=useState("active");
  const [editS,setEditS]=useState(null);
  const [search,setSearch]=useState("");
  const [infoS,setInfoS]=useState(null);
  const [invites,setInvites]=useState({});
  const [expandAll,setExpandAll]=useState(false);
  const [expandedIds,setExpandedIds]=useState(new Set());
  const [showFamilyModal,setShowFamilyModal]=useState(false);
  const [collapsedFamilies,setCollapsedFamilies]=useState(new Set());
  const familyManagerRef=useRef(null);
  const [confirmDeleteStudent,setConfirmDeleteStudent]=useState(false);
  const [confirmDeactivate,setConfirmDeactivate]=useState(false);
  // Set only when doSave's final, ref-based revalidation (getLatestClasses/getLatestStudents)
  // finds a block that the props-driven render didn't yet know about — the narrow same-tick race.
  // null means "trust the reactive, props-derived blocking list below"; once set, it overrides
  // that list until the panel is reset (new edit session, status re-toggled, or a normal
  // subsequent render already agrees, at which point it's cleared back to null).
  const [freshBlockOverride,setFreshBlockOverride]=useState(null);
  const savingEditRef=useRef(false);

  // Load invite status and detect active students (have messages)
  useEffect(()=>{
    if(!userId) return;
    Promise.all([
      supabase.from("invites").select("student_id,used").eq("coach_id",userId),
      supabase.from("messages").select("student_id").eq("coach_id",userId)
    ]).then(([invRes,msgRes])=>{
      const map={};
      const activeStudents=new Set((msgRes.data||[]).map(m=>m.student_id));
      (invRes.data||[]).forEach(inv=>{
        if(inv.used||activeStudents.has(inv.student_id)) map[inv.student_id]="active";
        else map[inv.student_id]="invited";
      });
      // Also mark students with messages but no invite as active
      activeStudents.forEach(sid=>{if(!map[sid]) map[sid]="active";});
      setInvites(map);
    });
  },[userId,students]);
  const searchLower=search.trim().toLowerCase();
  const familyMatchesSearch=fam=>!searchLower||(fam.name||"").toLowerCase().includes(searchLower)||(fam.responsible?.name||"").toLowerCase().includes(searchLower);
  const studentMatchesSearch=s=>!searchLower||s.name.toLowerCase().includes(searchLower);
  // Activos: active or no status field at all (isStudentActive). Inactivos: explicitly marked
  // only. Todos: both. Search still applies within whichever of these is selected.
  const studentMatchesStatus=s=>statusFilter==="all"?true:statusFilter==="inactive"?!isStudentActive(s):isStudentActive(s);

  const usedIds=new Set();
  const allFamilyGroups=[];
  (families||[]).forEach(fam=>{
    const allMembers=students.filter(s=>s.familyId===fam.id);
    if(allMembers.length===0) return;
    allMembers.forEach(m=>usedIds.add(m.id));
    const famMatches=familyMatchesSearch(fam);
    const members=(famMatches?allMembers:allMembers.filter(studentMatchesSearch)).filter(studentMatchesStatus);
    if(members.length===0) return;
    allFamilyGroups.push({family:fam,members});
  });
  const ungroupedAll=students.filter(s=>!usedIds.has(s.id)&&studentMatchesSearch(s)&&studentMatchesStatus(s));

  const familyGroups=f==="students"?[]:allFamilyGroups;
  const ungrouped=f==="families"?[]:ungroupedAll;
  const list=[...familyGroups.flatMap(g=>g.members),...ungrouped];
  return (
    <div style={{flex:1,display:"flex",flexDirection:"column",background:C.bg,overflow:"hidden"}}>
      <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"16px 16px 16px",flexShrink:0}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:12}}>
          <div style={{fontSize:18,fontWeight:800,color:C.white}}>Mis Alumnos</div>
          <div style={{display:"flex",gap:8}}>
            <button onClick={()=>setShowFamilyModal(true)} style={{padding:"8px 12px",borderRadius:20,border:"none",background:"rgba(255,255,255,0.2)",color:C.white,fontSize:12,cursor:"pointer",fontWeight:700}}>👨‍👩‍👧 Crear Familias</button>
            <button onClick={onAdd} style={{padding:"8px 16px",borderRadius:20,border:"none",background:"linear-gradient(135deg,#52C048,#65CE5A)",color:C.white,fontSize:12,cursor:"pointer",fontWeight:700}}>+ Nuevo</button>
          </div>
        </div>
        <div style={{position:"relative",marginBottom:12}}>
          <div style={{position:"absolute",left:12,top:"50%",transform:"translateY(-50%)",pointerEvents:"none"}}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.6)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          </div>
          <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Buscar alumno, familia o representante..." style={{width:"100%",padding:"10px 36px 10px 36px",borderRadius:12,border:"none",fontSize:14,boxSizing:"border-box",background:"rgba(255,255,255,0.18)",color:C.white,outline:"none"}}/>
          {search&&<button onClick={()=>setSearch("")} style={{position:"absolute",right:10,top:"50%",transform:"translateY(-50%)",background:"none",border:"none",cursor:"pointer",color:"rgba(255,255,255,0.7)",fontSize:18,lineHeight:1}}>×</button>}
        </div>
        <div style={{display:"flex",gap:8,marginBottom:8}}>
          {[["all","Todos"],["families","Familias"],["students","Solo alumnos"]].map(([k,l])=>(
            <button key={k} onClick={()=>setF(k)} style={{padding:"6px 14px",borderRadius:20,border:"none",cursor:"pointer",fontSize:12,fontWeight:600,background:f===k?C.white:C.whiteA,color:f===k?C.blue2:C.white}}>{l}</button>
          ))}
        </div>
        <div style={{display:"flex",gap:8}}>
          {[["active","Activos"],["inactive","Inactivos"],["all","Todos"]].map(([k,l])=>(
            <button key={k} onClick={()=>setStatusFilter(k)} style={{padding:"6px 14px",borderRadius:20,border:"none",cursor:"pointer",fontSize:12,fontWeight:600,background:statusFilter===k?C.white:C.whiteA,color:statusFilter===k?C.blue2:C.white}}>{l}</button>
          ))}
        </div>
      </div>
      <div style={{flex:1,overflowY:"auto",padding:16,paddingBottom:"calc(120px + env(safe-area-inset-bottom, 34px))"}}>
        {list.length===0&&<div style={{textAlign:"center",padding:"32px 0",color:C.mutedDark,fontSize:14}}>No se encontraron alumnos</div>}
        <div style={{display:"flex",justifyContent:"flex-end",marginBottom:8}}>
          <button onClick={()=>{setExpandAll(v=>!v);setExpandedIds(new Set());}} style={{background:C.blueL,border:"none",borderRadius:10,padding:"10px 16px",cursor:"pointer",display:"flex",alignItems:"center",gap:6}}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={C.blue2} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">{expandAll?<><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></>:<><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></>}</svg>
            <span style={{fontSize:13,fontWeight:700,color:C.blue2}}>{expandAll?"Compactar":"Expandir"}</span>
          </button>
        </div>
        {(()=>{
          // Render: family cards first, then ungrouped students (grouping/filtering already computed above)
          const allItems=[];
          familyGroups.forEach(g=>{
            allItems.push({type:"familyHeader",family:g.family,members:g.members});
            g.members.forEach(s=>allItems.push({type:"student",student:s,family:g.family}));
          });
          ungrouped.forEach(s=>allItems.push({type:"student",student:s,family:null}));
          return allItems.map((item,idx)=>{
            if(item.type==="familyHeader"){
              const fam=item.family;const members=item.members;
              const isCollapsed=collapsedFamilies.has(fam.id);
              return (
                <WhiteCard key={"fh-"+fam.id} onClick={()=>setShowFamilyModal(true)} style={{marginBottom:isCollapsed?10:6,marginTop:idx>0?8:0,background:"linear-gradient(135deg,#E8EDF8,#DDE3F0)",cursor:"pointer",border:"1px solid #C5D0E6"}}>
                  <div style={{display:"flex",alignItems:"center",gap:12}}>
                    <div style={{width:44,height:44,borderRadius:"50%",background:"linear-gradient(135deg,#1565C0,#42A5F5)",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87"/><path d="M16 3.13a4 4 0 010 7.75"/></svg>
                    </div>
                    <div style={{flex:1,textAlign:"left"}}>
                      <div style={{fontWeight:800,fontSize:14,color:"#0D1B4B"}}>{fam.name}</div>
                      {fam.responsible?.name&&<div style={{fontSize:12,color:C.mutedDark,marginBottom:2}}>Representante: {fam.responsible.name}</div>}
                      <div style={{fontSize:12,color:C.mutedDark,marginBottom:2}}>{members.length} miembro{members.length!==1?"s":""} ({members.map((m,i)=>i===members.length-1&&i>0?" y "+m.name:m.name).join(", ")})</div>
                      <div style={{display:"flex",alignItems:"center",gap:5}}><div style={{width:7,height:7,borderRadius:"50%",background:C.green}}></div><span style={{fontSize:11,color:C.green,fontWeight:600}}>Activo</span></div>
                    </div>
                    <button onClick={(e)=>{e.stopPropagation();setCollapsedFamilies(p=>{const n=new Set(p);if(n.has(fam.id))n.delete(fam.id);else n.add(fam.id);return n;});}} style={{background:"rgba(255,255,255,0.55)",border:"none",cursor:"pointer",padding:8,borderRadius:8,flexShrink:0,display:"flex"}}>
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#1565C0" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">{isCollapsed?<polyline points="6 9 12 15 18 9"/>:<polyline points="18 15 12 9 6 15"/>}</svg>
                    </button>
                  </div>
                </WhiteCard>
              );
            }
            const s=item.student;const fam=item.family;
            if(fam&&collapsedFamilies.has(fam.id)) return null;
            const combo=getCombo(s); const rem=getRem(s,classes);
            const isExpanded=expandAll?!expandedIds.has(s.id):expandedIds.has(s.id);
            const toggleExpand=()=>setExpandedIds(p=>{const n=new Set(p);if(n.has(s.id))n.delete(s.id);else n.add(s.id);return n;});
          const studentCard=(
            <WhiteCard style={{marginBottom:fam?0:10}}>
              <div style={{display:"flex",alignItems:"center",gap:12}}>
                {s.photo?<img src={s.photo} style={{width:44,height:44,borderRadius:"50%",objectFit:"cover",flexShrink:0}}/>:<div style={{width:44,height:44,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:13,fontWeight:700,color:C.white,flexShrink:0}}>{s.avatar}</div>}
                <div style={{flex:1,minWidth:0}}>
                  <div style={{display:"flex",alignItems:"center",gap:6}}>
                    <span style={{fontWeight:700,fontSize:14,color:C.text}}>{s.name}</span>
                    <button onClick={()=>{setEditS({...s});setConfirmDeleteStudent(false);setConfirmDeactivate(false);setFreshBlockOverride(null);}} style={{background:"none",border:"none",cursor:"pointer",padding:2}}>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={C.blue2} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                    </button>
                  </div>
                  <div style={{fontSize:12,color:C.mutedDark,marginBottom:4,textAlign:"left"}}>{"Alta: "+(()=>{const d=s.createdAt||getCombo(s)?.date;return d?fmtDate(d):"—";})()}</div>
                  {fam&&<div style={{fontSize:10,color:"#1565C0",fontWeight:600,marginBottom:3,display:"flex",alignItems:"center",gap:4}}><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#1565C0" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87"/><path d="M16 3.13a4 4 0 010 7.75"/></svg>{fam.name}{fam.responsible?.studentId===s.id?" (Responsable)":""}</div>}
                  <div style={{display:"flex",alignItems:"center",gap:5}}><div style={{width:7,height:7,borderRadius:"50%",background:isStudentActive(s)?C.green:"#BDBDBD"}}></div><span style={{fontSize:11,color:isStudentActive(s)?C.green:"#BDBDBD",fontWeight:600}}>{isStudentActive(s)?"Activo":"Inactivo"}</span></div>
                </div>
                <div style={{display:"flex",alignItems:"center",gap:8}}>
                  {invites[s.id]==="invited"&&<div style={{fontSize:10,fontWeight:700,color:"#5C7A9F",background:"#E8EEF4",padding:"3px 10px",borderRadius:10,letterSpacing:0.5}}>📩 INVITACIÓN ENVIADA</div>}
                  {invites[s.id]==="active"&&<div style={{fontSize:10,fontWeight:700,color:"#2E7D32",background:"#EDFBEC",padding:"3px 10px",borderRadius:10,letterSpacing:0.5}}>✅ APP ACTIVA</div>}
                  <button onClick={toggleExpand} style={{background:C.blueL,border:"none",cursor:"pointer",padding:8,borderRadius:8}}>
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke={C.blue2} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">{isExpanded?<polyline points="18 15 12 9 6 15"/>:<polyline points="6 9 12 15 18 9"/>}</svg>
                  </button>
                </div>
              </div>
              {isExpanded&&(
                <div style={{display:"flex",gap:8,marginTop:12,paddingTop:12,borderTop:"1px solid "+C.border}}>
                  <button onClick={()=>setInfoS(infoS?.id===s.id?null:s)} style={{flex:1,background:C.blueL,border:"none",borderRadius:12,padding:"14px 0",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
                    <span style={{fontSize:12,fontWeight:700,color:C.blue2}}>VER PAGOS</span>
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke={C.blue2} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
                  </button>
                  <button onClick={()=>onChat&&onChat(s)} style={{flex:1,background:C.blueL,border:"none",borderRadius:12,padding:"14px 0",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
                    <span style={{fontSize:12,fontWeight:700,color:C.blue2}}>CHATEAR</span>
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke={C.blue2} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg>
                  </button>
                  <button onClick={()=>onInviteStudent&&onInviteStudent(s)} style={{flex:1,background:C.blueL,border:"none",borderRadius:12,padding:"14px 0",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
                    <span style={{fontSize:12,fontWeight:700,color:C.blue2}}>INVITAR</span>
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke={C.blue2} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12v8a2 2 0 002 2h12a2 2 0 002-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg>
                  </button>
                </div>
              )}
              {/* Info panel */}
              {infoS?.id===s.id&&(()=>{
                const myClasses=classes.filter(c=>c.students&&c.students.includes(s.id));
                const rem=getRem(s,classes); const combo=getCombo(s);
                const isRed=rem!==null&&rem<0||(!combo?.paid);
                const noData=!combo||(!combo.total&&!combo.paidCount&&!combo.paid);
                const statusColor=noData?"#9BACCB":rem===null?C.blue2:isRed?"#C62828":rem===0?"#43A047":C.blue2;
                const statusLabel=noData?"Sin registro":rem===null?"Mensual":isRed?"A cobrar":rem===0?"Al día":"Programadas";
                // Mini 4-column summary — canonical counters, same source as Cobros
                // (getAccountCounters). Visibility gate preserves the original rule
                // (at least one scheduled date, not just an entitlement record) via
                // getClassEntitlements, without recomputing isPaid/isGiven.
                const hasAccountDates=getClassEntitlements(s).some(c=>(c.dates||[]).length>0);
                return (
                  <div style={{marginTop:12,paddingTop:12,borderTop:"1px solid "+C.border}}>
                    {/* Classes */}
                    {myClasses.length>0&&(
                      <div style={{marginBottom:10}}>
                        <div style={{fontSize:11,fontWeight:700,color:C.mutedDark,marginBottom:6}}>CLASES</div>
                        {[...new Map(myClasses.map(c=>[c.title,c])).values()].slice(0,3).map(cls=>(
                          <div key={cls.id} style={{display:"flex",alignItems:"center",gap:8,marginBottom:4}}>
                            <div style={{flex:1,fontSize:12,fontWeight:600,color:C.text}}>{cls.title}</div>
                            <div style={{fontSize:11,color:C.mutedDark}}>{cls.time}</div>
                            <div style={{display:"flex",gap:3}}>
                              {(cls.days||[]).map(d=><span key={d} style={{fontSize:9,padding:"2px 5px",borderRadius:10,background:C.blueL,color:C.blue2,fontWeight:600}}>{d}</span>)}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                    {myClasses.length===0&&<div style={{fontSize:12,color:C.mutedDark,marginBottom:10}}>Sin clases asignadas</div>}
                    {/* Estado de Cuenta - 4 columns — canonical getAccountCounters */}
                    {hasAccountDates&&(()=>{
                      const counters=getAccountCounters(s,classes);
                      const miniCols=[{n:counters.noPagadas,c:"#C62828",bg:"#FFEBEE",l:"No Pag."},{n:counters.pagadas,c:"#2E7D32",bg:"#EDFBEC",l:"Pagada"},{n:counters.restantes,c:C.blue2,bg:C.blueL,l:"Restantes"},{n:counters.realizadas,c:"#555",bg:"#F5F5F5",l:"Realiz."}];
                      return (
                        <>
                          <div style={{fontSize:11,fontWeight:700,color:C.mutedDark,marginBottom:6}}>ESTADO DE CUENTA</div>
                          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr 1fr",gap:4}}>
                            {miniCols.map((col,i)=>(
                              <div key={i} style={{background:col.bg,borderRadius:8,padding:"6px 2px",textAlign:"center"}}>
                                <div style={{fontSize:15,fontWeight:900,color:col.c,lineHeight:1}}>{col.n}</div>
                                <div style={{fontSize:8,fontWeight:700,color:col.c,marginTop:2}}>{col.l}</div>
                              </div>
                            ))}
                          </div>
                        </>
                      );
                    })()}
                  </div>
                );
              })()}
            </WhiteCard>
          );
          return (
            <div key={s.id} style={fam?{marginLeft:14,paddingLeft:12,marginBottom:10,borderLeft:"2px solid #C5D0E6"}:undefined}>
              {studentCard}
            </div>
          );
        });
        })()}
      </div>
      <button onClick={onAdd} style={{position:"fixed",bottom:"calc(var(--nav-h) + var(--safe-bottom) + 12px)",right:20,width:56,height:56,borderRadius:"50%",border:"none",background:"linear-gradient(135deg,#52C048,#65CE5A)",color:C.white,fontSize:28,cursor:"pointer",zIndex:50,display:"flex",alignItems:"center",justifyContent:"center"}}>+</button>
      {editS&&(
        <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:200,display:"flex",flexDirection:"column",background:C.bg}}>
          <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"calc(14px + var(--safe-top)) 16px 14px",display:"flex",alignItems:"center",gap:12,flexShrink:0}}>
            <button onClick={()=>{setEditS(null);setConfirmDeactivate(false);setFreshBlockOverride(null);}} style={{background:C.whiteA,border:"none",borderRadius:"50%",width:32,height:32,cursor:"pointer",color:C.white,fontSize:20,display:"flex",alignItems:"center",justifyContent:"center"}}>{"‹"}</button>
            <span style={{flex:1,fontWeight:800,fontSize:16,color:C.white}}>Editar Alumno</span>
          </div>
          <div style={{flex:1,overflowY:"auto",background:C.bg,padding:20}}>
            <div style={{textAlign:"center",marginBottom:24}}>
              <div style={{position:"relative",width:88,height:88,margin:"0 auto"}}>
                {editS.photo
                  ?<img src={editS.photo} style={{width:88,height:88,borderRadius:"50%",objectFit:"cover",border:"3px solid "+C.blue2}}/>
                  :<div style={{width:88,height:88,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:28,fontWeight:800,color:C.white}}>{editS.avatar}</div>
                }
                <label htmlFor="editAvInput" style={{position:"absolute",bottom:0,right:0,width:28,height:28,borderRadius:"50%",background:C.blue2,border:"2px solid "+C.white,display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer"}}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={C.white} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/><circle cx="12" cy="13" r="4"/></svg>
                </label>
                <input id="editAvInput" type="file" accept="image/*" style={{display:"none"}} onChange={e=>{const id=editS.id;handlePhotoFile(e,photo=>setEditS(prev=>prev&&prev.id===id?{...prev,photo}:prev));}}/>
              </div>
              {editS.photo&&<button onClick={()=>setEditS({...editS,photo:null})} style={{marginTop:8,background:"none",border:"none",cursor:"pointer",fontSize:12,color:C.mutedDark,textDecoration:"underline"}}>Eliminar foto</button>}
            </div>
            <div style={{marginBottom:14}}><label style={{fontSize:13,color:C.blue,fontWeight:700,display:"block",marginBottom:6}}>Nombre completo</label><input value={editS.name} onChange={e=>setEditS({...editS,name:e.target.value})} style={{width:"100%",padding:"13px 16px",borderRadius:12,border:"1.5px solid "+C.border,fontSize:14,boxSizing:"border-box",color:C.text,background:C.white,outline:"none"}}/></div>
            <div style={{marginBottom:14}}><label style={{fontSize:13,color:C.blue,fontWeight:700,display:"block",marginBottom:6}}>Teléfono</label><input value={editS.phone||""} onChange={e=>setEditS({...editS,phone:e.target.value})} placeholder="0981 123 456" style={{width:"100%",padding:"13px 16px",borderRadius:12,border:"1.5px solid "+C.border,fontSize:14,boxSizing:"border-box",color:C.text,background:C.white,outline:"none"}}/></div>
            <div style={{marginBottom:20}}><label style={{fontSize:13,color:C.blue,fontWeight:700,display:"block",marginBottom:6}}>Email</label><input value={editS.email||""} onChange={e=>setEditS({...editS,email:e.target.value})} placeholder="alumno@correo.com" type="email" style={{width:"100%",padding:"13px 16px",borderRadius:12,border:"1.5px solid "+C.border,fontSize:14,boxSizing:"border-box",color:C.text,background:C.white,outline:"none"}}/></div>
            <div style={{marginBottom:24}}>
              <label style={{fontSize:13,color:C.blue,fontWeight:700,display:"block",marginBottom:8}}>Estado del alumno</label>
              <div style={{display:"flex",gap:10}}>
                {[["active","● Activo"],["inactive","○ Inactivo"]].map(([k,l])=>(
                  <button key={k} onClick={()=>{setEditS({...editS,status:k});setConfirmDeactivate(false);setFreshBlockOverride(null);}} style={{flex:1,padding:"13px",borderRadius:12,border:"2px solid "+(editS.status===k?(k==="active"?C.green:C.border):"transparent"),background:editS.status===k?(k==="active"?C.greenL:C.bg):C.bg,color:editS.status===k?(k==="active"?C.green:C.mutedDark):C.mutedDark,fontSize:14,cursor:"pointer",fontWeight:700}}>{l}</button>
                ))}
              </div>
            </div>
            {(()=>{
              // Confirmation gate: only for an active -> inactive transition (compared against the
              // student's CURRENT persisted status in `students`, not just editS's own in-progress
              // edits) — reactivating (inactive -> active) or any other field change saves directly,
              // exactly as before. savingEditRef blocks a double-click from ever reaching onUpdate twice.
              // Nothing here is cached in state: originalStudent/isDeactivating/the warning text
              // below are recomputed on every render straight from the `students`/`classes` props,
              // so if either changes while the panel is open (a concurrent edit landing from
              // reconciliation) the very next render already reflects it — the same "revalidate
              // immediately before saving" guarantee this whole file already relies on elsewhere,
              // never a value frozen at the moment the panel first opened.
              const originalStudent=students.find(x=>x.id===editS.id);
              const isDeactivating=isStudentActive(originalStudent)&&editS.status==="inactive";
              // Purely informational/gating — reuses hasAnyDeuda, the exact same canonical function
              // Cobros itself uses (Dashboard's cobrosAlerts, PaymentsTab's "En mora" filter) to
              // decide pendiente/en mora, so there is no second definition of "has debt" anywhere.
              // Blocking classes reuse getBlockingClassNamesForStudent (see its own comment for the
              // exact "vigente" definition: today-or-later, not cancelled, student still a member).
              // Neither ever touches combos/deuda/asistencia/classes — read-only, for the message
              // and the write-gate below. freshBlockOverride, once set by doSave's ref-based
              // recheck, takes priority over this props-derived list until reset.
              const hasDebt=isDeactivating&&hasAnyDeuda(originalStudent,classes);
              const blockingClassNames=isDeactivating?(freshBlockOverride||getBlockingClassNamesForStudent(editS.id,classes,TODAY_DATE)):[];
              const isBlocked=blockingClassNames.length>0;
              const deactivateMessage=hasDebt
                ?"Este alumno tiene una deuda pendiente. Al marcarlo inactivo desaparecerá de Cobros, pero conservará su deuda y su historial. No se generarán nuevos cobros mientras permanezca fuera de clases."
                :"Al marcarlo inactivo dejará de aparecer en Cobros. Su historial se conservará.";
              const doSave=()=>{
                if(!editS.name.trim()||savingEditRef.current) return;
                if(isDeactivating){
                  // Final, synchronous revalidation against the freshest possible state — never
                  // just the students/classes props, which only reflect the last completed render.
                  // Catches the narrow race where a class was added (must block) or the student was
                  // removed from every class (must now be allowed to proceed) between the panel
                  // opening/re-rendering and this exact click.
                  const freshClasses=getLatestClasses?getLatestClasses():classes;
                  const freshStudents=getLatestStudents?getLatestStudents():students;
                  const freshOriginal=freshStudents.find(x=>x.id===editS.id);
                  if(!isStudentActive(freshOriginal)){setEditS(null);setConfirmDeactivate(false);setFreshBlockOverride(null);return;}
                  const freshBlocking=getBlockingClassNamesForStudent(editS.id,freshClasses,TODAY_DATE);
                  if(freshBlocking.length>0){setFreshBlockOverride(freshBlocking);return;}
                }
                savingEditRef.current=true;
                onUpdate(editS);
                setEditS(null);
                setConfirmDeactivate(false);
                setFreshBlockOverride(null);
                savingEditRef.current=false;
              };
              if(isDeactivating&&confirmDeactivate){
                if(isBlocked){
                  return (
                    <div style={{padding:12,borderRadius:14,background:"#FFEBEE",border:"1px solid #FFCDD2",marginBottom:10}}>
                      <div role="alert" aria-live="polite" style={{fontSize:13,color:"#C62828",fontWeight:600,marginBottom:8,textAlign:"center"}}>Para marcar a este alumno como inactivo, primero debés quitarlo de sus clases actuales. Esto evita que se sigan generando cobros o consumiendo clases.</div>
                      <ul style={{margin:"0 0 10px",paddingLeft:18,fontSize:12,color:"#C62828",fontWeight:600}}>
                        {blockingClassNames.map(name=><li key={name}>{name}</li>)}
                      </ul>
                      <button onClick={()=>{setConfirmDeactivate(false);setFreshBlockOverride(null);}} style={{width:"100%",padding:"12px",borderRadius:12,border:"1.5px solid "+C.border,background:C.white,cursor:"pointer",fontSize:13,color:C.mutedDark,fontWeight:700}}>Cancelar</button>
                    </div>
                  );
                }
                return (
                  <div style={{padding:12,borderRadius:14,background:"#FFF3E0",border:"1px solid #FFE0B2",marginBottom:10}}>
                    <div role="alert" aria-live="polite" style={{fontSize:13,color:"#E65100",fontWeight:600,marginBottom:10,textAlign:"center"}}>{deactivateMessage}</div>
                    <div style={{display:"flex",gap:8}}>
                      <button onClick={()=>{setConfirmDeactivate(false);setFreshBlockOverride(null);}} style={{flex:1,padding:"12px",borderRadius:12,border:"1.5px solid "+C.border,background:C.white,cursor:"pointer",fontSize:13,color:C.mutedDark,fontWeight:700}}>Cancelar</button>
                      <button onClick={doSave} style={{flex:1,padding:"12px",borderRadius:12,border:"none",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",color:C.white,cursor:"pointer",fontSize:13,fontWeight:800}}>Confirmar inactivación</button>
                    </div>
                  </div>
                );
              }
              return (
                <button onClick={()=>{if(!editS.name.trim())return;if(isDeactivating){setConfirmDeactivate(true);return;}doSave();}} style={{width:"100%",padding:"15px",borderRadius:14,border:"none",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",color:C.white,fontSize:15,cursor:"pointer",fontWeight:800,marginBottom:10}}>Guardar cambios</button>
              );
            })()}
            {confirmDeleteStudent?(
              <div style={{padding:12,borderRadius:14,background:"#FFEBEE",border:"1px solid #FFCDD2",marginBottom:20}}>
                <div style={{fontSize:13,color:"#C62828",fontWeight:600,marginBottom:10,textAlign:"center"}}>¿Eliminar a {editS.name}? Esta acción no se puede deshacer.</div>
                <div style={{display:"flex",gap:8}}>
                  <button onClick={()=>setConfirmDeleteStudent(false)} style={{flex:1,padding:"12px",borderRadius:12,border:"1.5px solid "+C.border,background:C.white,cursor:"pointer",fontSize:13,color:C.mutedDark,fontWeight:700}}>Cancelar</button>
                  <button onClick={()=>{onDelete(editS.id);setEditS(null);setConfirmDeleteStudent(false);}} style={{flex:1,padding:"12px",borderRadius:12,border:"none",background:"#C62828",color:C.white,cursor:"pointer",fontSize:13,fontWeight:800}}>Eliminar</button>
                </div>
              </div>
            ):(
              <button onClick={()=>setConfirmDeleteStudent(true)} style={{width:"100%",padding:"15px",borderRadius:14,border:"none",background:"#FFF0F0",color:"#D32F2F",fontSize:15,cursor:"pointer",fontWeight:700,display:"flex",alignItems:"center",justifyContent:"center",gap:10,marginBottom:20}}>🗑 Eliminar alumno</button>
            )}
          </div>
        </div>
      )}
      {showFamilyModal&&(
        <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.7)",zIndex:9999,display:"flex",alignItems:"flex-end"}}>
          <div style={{background:"#F5F7FF",borderRadius:"24px 24px 0 0",width:"100%",maxHeight:"85vh",display:"flex",flexDirection:"column",boxSizing:"border-box"}}>
            <div style={{padding:"28px 20px 20px",overflowY:"auto",flex:1,minHeight:0,boxSizing:"border-box"}}>
              <div style={{width:40,height:4,borderRadius:2,background:"#DDE3F0",margin:"0 auto 20px"}}></div>
              <div style={{fontWeight:900,fontSize:19,color:"#0D1B4B",marginBottom:16}}>👨‍👩‍👧 Grupos Familiares</div>
              <FamilyManager ref={familyManagerRef} hideCreateButton families={families} setFamilies={setFamilies} students={students} onUpdateStudent={onUpdate} onAddStudent={onAddStudentDirect}/>
            </div>
            <div style={{display:"flex",gap:8,padding:"12px 20px",paddingBottom:"calc(14px + env(safe-area-inset-bottom, 34px))",borderTop:"1px solid "+C.border,background:"#F5F7FF",flexShrink:0}}>
              <button onClick={()=>familyManagerRef.current?.openCreate()} style={{flex:1,padding:"12px",borderRadius:12,border:"none",background:"linear-gradient(135deg,#52C048,#65CE5A)",color:C.white,fontSize:12,cursor:"pointer",fontWeight:800}}>+ Crear Familia</button>
              <button onClick={()=>setShowFamilyModal(false)} style={{flex:1,padding:"12px",borderRadius:12,border:"1.5px solid "+C.border,background:C.white,cursor:"pointer",fontSize:12,color:C.mutedDark,fontWeight:700}}>Cerrar</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function InviteModal({ student, onClose }) {
  const [code,setCode]=useState("");
  const [status,setStatus]=useState("loading"); // "loading" | "success" | "error"
  const [errKind,setErrKind]=useState(null); // "no_email" | "generic"
  const [copied,setCopied]=useState(false);
  useEffect(()=>{
    if(!student) return;
    let cancelled=false;
    setStatus("loading");
    setCode("");
    setErrKind(null);
    supabase.rpc("create_student_invite",{p_student_id:student.id})
      .then(({data,error})=>{
        if(cancelled) return;
        if(error||!data?.ok){
          setErrKind(error?.message?.includes("has no email on file")?"no_email":"generic");
          setStatus("error");
          return;
        }
        setCode(data.code);
        setStatus("success");
      });
    return ()=>{cancelled=true;};
  },[student?.id]);
  // Built from the origin the coach is using — like the signups' emailRedirectTo, never a hardcoded domain.
  const url=window.location.origin+"/?invite="+code;
  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.5)",zIndex:999,display:"flex",alignItems:"flex-end"}}>
      <div style={{background:"#fff",borderRadius:"24px 24px 0 0",padding:"28px 20px 44px",width:"100%",boxSizing:"border-box",maxHeight:"90%",overflowY:"auto"}}>
        <div style={{width:40,height:4,borderRadius:2,background:"#DDE3F0",margin:"0 auto 20px"}}></div>
        <div style={{fontWeight:900,fontSize:18,color:C.text,marginBottom:4}}>Invitar a {student.name}</div>
        <div style={{fontSize:13,color:C.mutedDark,marginBottom:20}}>Compartí este link para que el alumno se registre.</div>
        {status==="loading"&&<div style={{textAlign:"center",padding:20,color:C.mutedDark}}>Generando...</div>}
        {status==="error"&&(
          <div style={{marginBottom:20,padding:10,borderRadius:10,background:"#FFEBEE",border:"1px solid #FFCDD2"}}>
            <div style={{fontSize:12,color:"#C62828"}}>{errKind==="no_email"?"Este alumno no tiene un email cargado. Agregá un email a su ficha antes de generar la invitación.":"No pudimos generar la invitación. Intentá de nuevo."}</div>
          </div>
        )}
        {status==="success"&&(
          <div>
            {(()=>{const qr=inviteQrPath(url);return (
              <div style={{background:"#F5F5F5",borderRadius:12,padding:"14px 16px",marginBottom:12,textAlign:"center"}}>
                <div style={{fontSize:11,fontWeight:700,color:C.mutedDark,marginBottom:8}}>ESCANEÁ PARA UNIRTE</div>
                <svg data-invite-qr="" role="img" aria-label={"QR de invitación para "+student.name} width="184" height="184" viewBox={"0 0 "+qr.size+" "+qr.size} shapeRendering="crispEdges" style={{display:"block",margin:"0 auto",borderRadius:8,background:"#fff"}}>
                  <rect width={qr.size} height={qr.size} fill="#fff"/>
                  <path d={qr.d} fill="#000"/>
                </svg>
              </div>
            );})()}
            <div style={{background:C.blueL,borderRadius:12,padding:"14px 16px",marginBottom:12}}>
              <div style={{fontSize:11,fontWeight:700,color:C.mutedDark,marginBottom:6}}>LINK</div>
              <div style={{fontSize:13,color:C.blue2,fontWeight:600,wordBreak:"break-all"}}>{url}</div>
            </div>
            <div style={{background:"#F5F5F5",borderRadius:12,padding:"14px 16px",marginBottom:16,textAlign:"center"}}>
              <div style={{fontSize:11,fontWeight:700,color:C.mutedDark,marginBottom:8}}>CÓDIGO</div>
              <div style={{fontSize:20,fontWeight:900,color:C.text,letterSpacing:1.5,lineHeight:1.35,wordBreak:"break-all",overflowWrap:"anywhere"}}>{code}</div>
            </div>
            <button onClick={()=>{
              const doCopy=()=>{
                if(navigator.clipboard&&navigator.clipboard.writeText){
                  navigator.clipboard.writeText(url).then(()=>{setCopied(true);setTimeout(()=>setCopied(false),2000);}).catch(()=>{
                    const el=document.createElement("textarea");el.value=url;document.body.appendChild(el);el.select();document.execCommand("copy");document.body.removeChild(el);setCopied(true);setTimeout(()=>setCopied(false),2000);
                  });
                } else {
                  const el=document.createElement("textarea");el.value=url;document.body.appendChild(el);el.select();document.execCommand("copy");document.body.removeChild(el);setCopied(true);setTimeout(()=>setCopied(false),2000);
                }
              };
              doCopy();
            }} style={{width:"100%",padding:"14px",borderRadius:14,border:"none",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",color:"#fff",fontSize:14,cursor:"pointer",fontWeight:800,marginBottom:10}}>{copied?"✓ Copiado!":"📋 Copiar link"}</button>
          </div>
        )}
        <button onClick={onClose} style={{width:"100%",padding:"13px",borderRadius:14,border:"none",background:"#F5F5F5",color:C.mutedDark,fontSize:14,cursor:"pointer",fontWeight:600}}>Cerrar</button>
      </div>
    </div>
  );
}

// Home «INVITAR ALUMNOS»: invites are per student (create_student_invite), so the tile first asks which
// student, then App opens the regular InviteModal for that one. Same sheet + StudentSearch row look.
function InviteStudentPicker({ students, onPick, onClose }) {
  const [query,setQuery]=useState("");
  const q=query.trim().toLowerCase();
  const list=students.filter(s=>!q||(s.name||"").toLowerCase().includes(q)).sort((a,b)=>(a.name||"").localeCompare(b.name||"","es"));
  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.5)",zIndex:999,display:"flex",alignItems:"flex-end"}}>
      <div style={{background:"#fff",borderRadius:"24px 24px 0 0",padding:"28px 20px 44px",width:"100%",boxSizing:"border-box",maxHeight:"90%",display:"flex",flexDirection:"column"}}>
        <div style={{width:40,height:4,borderRadius:2,background:"#DDE3F0",margin:"0 auto 20px",flexShrink:0}}></div>
        <div style={{fontWeight:900,fontSize:18,color:C.text,marginBottom:4}}>Invitar alumnos</div>
        <div style={{fontSize:13,color:C.mutedDark,marginBottom:16}}>Elegí a qué alumno querés invitar. Cada alumno recibe su propio link y QR.</div>
        {students.length===0?(
          <div style={{padding:"16px 14px",marginBottom:16,borderRadius:12,background:"#F5F5F5",fontSize:13,color:C.mutedDark,textAlign:"center"}}>Todavía no tenés alumnos activos. Agregá un alumno para poder invitarlo.</div>
        ):(
          <>
            <div style={{position:"relative",marginBottom:10,flexShrink:0}}>
              <input value={query} onChange={e=>setQuery(e.target.value)} placeholder="Buscar alumno..." style={{width:"100%",padding:"11px 36px 11px 14px",borderRadius:12,border:"1.5px solid "+C.border,fontSize:16,boxSizing:"border-box",background:C.bg,color:C.text,outline:"none"}}/>
              {query&&<button onClick={()=>setQuery("")} style={{position:"absolute",right:10,top:"50%",transform:"translateY(-50%)",background:"none",border:"none",cursor:"pointer",color:C.mutedDark,fontSize:18}}>×</button>}
            </div>
            <div style={{flex:1,minHeight:0,overflowY:"auto",borderRadius:12,border:"1.5px solid "+C.border,marginBottom:16}}>
              {list.length===0?<div style={{padding:"12px 14px",fontSize:13,color:C.mutedDark}}>No se encontraron alumnos</div>
              :list.map(s=>(
                <div key={s.id} onClick={()=>onPick(s)} style={{display:"flex",alignItems:"center",gap:12,padding:"10px 14px",borderBottom:"1px solid "+C.border,cursor:"pointer"}}>
                  <div style={{width:34,height:34,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:11,fontWeight:700,color:C.white,flexShrink:0}}>{s.avatar||(s.name||"?").trim()[0]?.toUpperCase()}</div>
                  <div style={{flex:1,textAlign:"left"}}><div style={{fontWeight:600,fontSize:14,color:C.text}}>{s.name}</div></div>
                  <div style={{background:C.blue2,borderRadius:8,padding:"5px 12px",color:C.white,fontSize:12,fontWeight:700}}>Invitar</div>
                </div>
              ))}
            </div>
          </>
        )}
        <button onClick={onClose} style={{width:"100%",padding:"13px",borderRadius:14,border:"none",background:"#F5F5F5",color:C.mutedDark,fontSize:14,cursor:"pointer",fontWeight:600,flexShrink:0}}>Cerrar</button>
      </div>
    </div>
  );
}

function MiniCalendar({ year, month, selDay, onSelect, classes=[] }) {
  const mN=["Enero","Febrero","Marzo","Abril","Mayo","Junio","Julio","Agosto","Septiembre","Octubre","Noviembre","Diciembre"];
  const dL=["Do","Lu","Ma","Mi","Ju","Vi","Sá"];
  const firstDow=new Date(year,month,1).getDay();
  const dim=new Date(year,month+1,0).getDate();
  const cells=[];
  for(let i=0;i<firstDow;i++) cells.push(null);
  for(let d=1;d<=dim;d++) cells.push(d);
  while(cells.length%7!==0) cells.push(null);
  return (
    <div style={{background:C.white,borderRadius:16,margin:"0 16px",padding:"14px",boxShadow:"0 2px 16px rgba(21,101,192,0.10)"}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12}}>
        <span style={{fontWeight:700,fontSize:15,color:C.text}}>{mN[month]+" "+year}</span>
        <div style={{display:"flex",gap:6}}>
          <button onClick={()=>onSelect("prev")} style={{background:C.blueL,border:"none",borderRadius:8,width:28,height:28,cursor:"pointer",color:C.blue2,fontWeight:700}}>{"‹"}</button>
          <button onClick={()=>onSelect("next")} style={{background:C.blueL,border:"none",borderRadius:8,width:28,height:28,cursor:"pointer",color:C.blue2,fontWeight:700}}>{"›"}</button>
        </div>
      </div>
      <div style={{display:"grid",gridTemplateColumns:"repeat(7,1fr)",marginBottom:4}}>
        {dL.map(l=><div key={l} style={{textAlign:"center",fontSize:11,fontWeight:700,color:C.mutedDark,padding:"2px 0"}}>{l}</div>)}
      </div>
      <div style={{display:"grid",gridTemplateColumns:"repeat(7,1fr)"}}>
        {cells.map((d,i)=>{
          if(!d) return <div key={"e"+i}></div>;
          const mm=String(month+1).padStart(2,"0"); const dd=String(d).padStart(2,"0");
          const ds=year+"-"+mm+"-"+dd; const isA=selDay===ds; const isTodayCell=ds===TODAY_DATE;
          const dayClasses=classes.filter(c=>c.date===ds&&!c.cancelled);
          const cancelledClasses=classes.filter(c=>c.date===ds&&c.cancelled&&!c.rescheduled);
          const hasClasses=dayClasses.length>0||cancelledClasses.length>0;
          return (
            <button key={i} onClick={()=>onSelect(ds)} style={{background:isA?"linear-gradient(135deg,"+C.blue2+","+C.blue3+")":isTodayCell?C.blueL:"transparent",border:isTodayCell&&!isA?"2px solid "+C.blue2:"none",borderRadius:"50%",width:34,height:34,margin:"auto",cursor:"pointer",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:1,position:"relative"}}>
              <span style={{fontSize:13,fontWeight:isA||hasClasses?700:400,color:isA?C.white:isTodayCell?C.blue2:C.text,lineHeight:1}}>{d}</span>
              {hasClasses&&(
                <div style={{display:"flex",gap:2,position:"absolute",bottom:4}}>
                  {dayClasses.slice(0,3).map((_,ci)=>(
                    <div key={ci} style={{width:4,height:4,borderRadius:"50%",background:isA?"rgba(255,255,255,0.8)":C.blue2}}></div>
                  ))}
                  {cancelledClasses.slice(0,2).map((_,ci)=>(
                    <div key={"c"+ci} style={{width:4,height:4,borderRadius:"50%",background:isA?"rgba(255,255,255,0.8)":"#E53935"}}></div>
                  ))}
                </div>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// Neutral sentinel for EditClassScreen's PAQUETE selector when a mensual combo's real package
// can't be identified from any safe, explicit source — never a guess by amount (more than one
// mensual package can share a price) and never "the first mensual package in the array" (the
// exact bug this replaces: array order has no relationship to which package a student actually
// has). Distinct from "" (Elegir..., meaning no package chosen at all) and from "otro".
const UNIDENTIFIED_MENSUAL_PACK="__unidentified_mensual__";
// Resolves which mensual package to preselect when reopening Editar Clase, trying only explicit,
// safe sources in order — combo.packId, then the reference EditClassScreen itself stored on the
// class row (class.studentPacks[sid].pack) the last time this exact student was saved, then the
// reference from the class's own creation-time snapshot (class.studentData) — each accepted only
// if it still names a package that exists today. Falls back to UNIDENTIFIED_MENSUAL_PACK, never to
// "first mensual package found". Pure; read-only.
function resolveMensualPackVal(combo,cls,sid,packages){
  const validId=(id)=>id!=null&&id!==""&&packages.some(p=>String(p.id)===String(id));
  if(validId(combo?.packId)) return String(combo.packId);
  const spPack=cls?.studentPacks?.[sid]?.pack??cls?.studentPacks?.[String(sid)]?.pack;
  if(validId(spPack)) return String(spPack);
  const sd=(cls?.studentData||[]).find(x=>x.id===sid);
  if(validId(sd?.packId)) return String(sd.packId);
  return UNIDENTIFIED_MENSUAL_PACK;
}
// Default cobroDia offered for a mensual selection with no combo yet (a brand-new student, or one
// switching to mensual) — the same "day of the class's own date" heuristic the save handler itself
// already falls back to when no explicit cobroDia is provided, so an untouched field still saves
// the same value it would have without this UI at all.
function defaultCobroDiaFor(cls){
  const d=cls?.date;
  const day=d?parseInt(d.split("-")[2]):NaN;
  return Number.isInteger(day)&&day>=1&&day<=31?day:new Date().getDate();
}

function EditClassScreen({ cls, students: initialStudents, onClose, onSave, onCreateStudent, packages=[], onDelete }) {
  if(!cls) return null;
  try {
  const [title,setTitle]=useState(cls.title); const [court,setCourt]=useState(cls.court);
  const [days,setDays]=useState([...cls.days]);
  const [t1,setT1]=useState(cls.time); const [t2,setT2]=useState(cls.timeEnd||"09:00");
  const [clsSt,setClsSt]=useState(()=>(cls.students||[]).filter(sid=>initialStudents.some(s=>s.id===sid)));
  // Frozen for the whole mount — "is this student new to the class" never re-evaluates mid-session
  // (adding then removing a student, or re-adding them, is still governed by this original snapshot).
  // Gates the Pagó/No pagó selector: editable only while a student is being newly added; an EXISTING
  // modern mensual student's payment is real data live in mensualidades[] and must never be toggled
  // from here. No hook needed: `cls` is a plain prop this component never mutates, and the parent
  // (Agenda) holds it in its own useState (editCls) — set once on open, untouched by re-renders — so
  // `cls.students` is already stable for the mount's whole lifetime; a useState here would only add a
  // hook call after this component's existing `if(!cls) return null;` early return, which oxlint's
  // rules-of-hooks conditional-call check would then flag as one more instance of the same class of
  // false positive already present (and tolerated) elsewhere in this function.
  const originalStudentIds=new Set(cls.students||[]);
  const [query,setQuery]=useState("");
  const [showCreateStudent,setShowCreateStudent]=useState(false);
  const [allStudents,setAllStudents]=useState(initialStudents);
  const [confirmDeleteClass,setConfirmDeleteClass]=useState(false);
  // Per-student package/amount editing
  const [studentPacks,setStudentPacks]=useState(()=>{
    const init={};
    cls.students.forEach(sid=>{
      const st=initialStudents.find(s=>s.id===sid);
      if(!st){init[sid]={pack:"",amount:0,paid:false,cobroDia:defaultCobroDiaFor(cls)};return;}
      // Display-only — never writes anything. Same canonical resolver AttModal/Dashboard use, so
      // "which combo is this" never drifts between screens.
      const clsRealId=cls._seriesId||cls.id;
      const combo=resolveStudentComboForClass(st,clsRealId,cls.date);
      if(!combo){init[sid]={pack:"",amount:0,paid:false,cobroDia:defaultCobroDiaFor(cls)};return;}
      // Find matching package - first try packId, then qty+amount, then qty
      let packVal="";
      if(combo.packId){
        packVal=combo.packId;
      } else if(combo.total===null||combo.packType==="mensual"){
        // Never "the first mensual package in the array" — that's the exact bug this replaces.
        // Only explicit, safe sources; falls back to a neutral "sin identificar" sentinel.
        packVal=resolveMensualPackVal(combo,cls,sid,packages);
      } else if(combo.packType==="individual"){
        const pkg=packages.find(p=>p.type==="individual"&&p.price===combo.amount)||
                  packages.find(p=>p.type==="individual");
        packVal=pkg?String(pkg.id):"individual";
      } else {
        const pkg=packages.find(p=>p.qty===combo.total&&p.price===combo.amount)||
                  packages.find(p=>p.qty===combo.total);
        packVal=pkg?String(pkg.id):String(combo.total);
      }
      init[sid]={pack:packVal,amount:combo?.amount||0,paid:resolveInitialMensualPaidVal(combo,cls.date),cobroDia:combo.cobroDia||defaultCobroDiaFor(cls)};
    });
    return init;
  });
  // Track which students were explicitly modified by the professor
  const [changedPacks,setChangedPacks]=useState(new Set());
  const available=allStudents.filter(s=>!clsSt.includes(s.id)&&(query.trim()===""||s.name.toLowerCase().includes(query.toLowerCase())));
  const clsRealId=cls._seriesId||cls.id;
  const iS={width:"100%",padding:"12px 14px",borderRadius:10,border:"1.5px solid "+C.border,fontSize:14,boxSizing:"border-box",background:C.white,color:C.text,outline:"none"};
  // Render-scope (not just inside the save handler) so the inline error below the day picker
  // reacts immediately to every change in clsSt/studentPacks/days — matching NewClassModal's
  // identical hasCombo predicate: any currently-assigned student whose package isn't individual
  // (combo, mensual, or the unidentified-mensual sentinel) makes this class recurring. Empty or
  // individual-only never shows it.
  const hasRecurringObligation=clsSt.some(sid=>{
    const sp=studentPacks[sid];
    if(!sp) return false;
    const pkg=packages.find(p=>String(p.id)===String(sp.pack));
    return sp.pack!=="individual"&&pkg?.type!=="individual"&&sp.pack!=="";
  });

  const handleCreateStudent=(data)=>{
    const newS={id:Date.now(),...data};
    setAllStudents(prev=>[...prev,newS]);
    setClsSt(prev=>[...prev,newS.id]);
    setChangedPacks(prev=>new Set([...prev,newS.id]));
    onCreateStudent&&onCreateStudent(newS);
    setShowCreateStudent(false);
  };

  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:200,display:"flex",flexDirection:"column",background:C.bg}}>
      <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"calc(14px + var(--safe-top)) 16px 14px",display:"flex",alignItems:"center",gap:12,flexShrink:0}}>
        <button onClick={onClose} style={{background:C.whiteA,border:"none",borderRadius:"50%",width:32,height:32,cursor:"pointer",color:C.white,fontSize:20,display:"flex",alignItems:"center",justifyContent:"center"}}>{"‹"}</button>
        <span style={{flex:1,fontWeight:800,fontSize:16,color:C.white}}>Modificar Clase</span>
      </div>
      <div style={{flex:1,overflowY:"auto",minHeight:0,padding:16}}>
        <div style={{marginBottom:14}}><label style={{fontSize:13,color:C.blue,fontWeight:700,display:"block",marginBottom:6}}>Título</label><input value={title} onChange={e=>setTitle(e.target.value)} style={iS}/></div>
        <div style={{marginBottom:14}}><label style={{fontSize:13,color:C.blue,fontWeight:700,display:"block",marginBottom:6}}>Local / Cancha</label><input value={court} onChange={e=>setCourt(e.target.value)} style={iS}/></div>
        <div style={{marginBottom:14}}>
          <label style={{fontSize:13,color:C.blue,fontWeight:700,display:"block",marginBottom:8}}>Días</label>
          <DayPicker value={days} onChange={setDays}/>
          {hasRecurringObligation&&!hasValidClassDays(days)&&(
            <div role="alert" aria-live="polite" style={{color:"#C62828",fontSize:12,fontWeight:700,marginTop:8}}>{NO_VALID_CLASS_DAYS_MESSAGE}</div>
          )}
        </div>
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:12,marginBottom:14}}>
          <div><label style={{fontSize:13,color:C.blue,fontWeight:700,display:"block",marginBottom:6}}>Hora inicio</label><TimePicker value={t1} onChange={setT1} style={{...iS,padding:"10px 8px"}}/></div>
          <div><label style={{fontSize:13,color:C.blue,fontWeight:700,display:"block",marginBottom:6}}>Hora fin</label><TimePicker value={t2} onChange={setT2} style={{...iS,padding:"10px 8px"}}/></div>
        </div>
        <div style={{marginBottom:20}}>
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:8}}>
            <label style={{fontSize:13,color:C.blue,fontWeight:700}}>Alumnos</label>
            <button onClick={()=>setShowCreateStudent(true)} style={{padding:"6px 12px",borderRadius:10,border:"none",background:"linear-gradient(135deg,#52C048,#65CE5A)",color:C.white,fontSize:11,cursor:"pointer",fontWeight:800,letterSpacing:0.3}}>+ CREAR ALUMNO</button>
          </div>
          {clsSt.map(sid=>{const st=allStudents.find(s=>s.id===sid);
            if(!st) return null;
            const isNewStudent=!originalStudentIds.has(sid);
            // Read-only gate for the paid readout: ANY existing mensual student — modern
            // (mensualidades[]) or legacy (combo.paid) — has real payment data owned by Cobros/
            // PagoModal; this screen only ever shows it, never edits it via the old Sí/No selector.
            // resolveInitialMensualPaidVal already reads the right source for each shape
            // (isModernMensual). Combo/individual keep the fully editable selector, unchanged.
            const existingCombo=isNewStudent?null:resolveStudentComboForClass(st,clsRealId,cls.date);
            const isExistingMensual=!isNewStudent&&existingCombo?.packType==="mensual";
            const selectedPkg=packages.find(p=>String(p.id)===String(studentPacks[sid]?.pack));
            const isMensualSelection=isExistingMensual||selectedPkg?.type==="mensual"||studentPacks[sid]?.pack==="mensual"||studentPacks[sid]?.pack===UNIDENTIFIED_MENSUAL_PACK;
            return (
            <div key={sid} style={{borderRadius:12,background:C.white,border:"1.5px solid "+C.border,marginBottom:8,overflow:"hidden"}}>
              <div style={{display:"flex",alignItems:"center",gap:12,padding:"10px 12px"}}>
                {st.photo?<img src={st.photo} style={{width:36,height:36,borderRadius:"50%",objectFit:"cover",flexShrink:0}}/>:<div style={{width:36,height:36,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:12,fontWeight:700,color:C.white,flexShrink:0}}>{st.avatar}</div>}
                <div style={{flex:1}}><div style={{fontWeight:600,fontSize:14,color:C.text}}>{st.name}</div></div>
                <button onClick={()=>setClsSt(prev=>prev.filter(x=>x!==sid))} style={{background:"#FFEBEE",border:"none",borderRadius:"50%",width:30,height:30,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#C62828" strokeWidth="3" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
              </div>
              {/* Package/amount per student */}
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8,padding:"0 12px 10px"}}>
                <div>
                  <div style={{fontSize:10,fontWeight:700,color:C.mutedDark,marginBottom:4}}>PAQUETE</div>
                  <select value={studentPacks[sid]?.pack||""} onChange={e=>{
                    const val=e.target.value;
                    const pkg=packages.find(p=>String(p.id)===val);
                    setStudentPacks(p=>({...p,[sid]:{...(p[sid]||{}),pack:val,amount:pkg?pkg.price:(p[sid]?.amount||0)}}));
                    setChangedPacks(prev=>new Set([...prev,sid]));
                  }} style={{...iS,padding:"8px 10px",fontSize:12}}>
                    <option value="">Elegir...</option>
                    {studentPacks[sid]?.pack===UNIDENTIFIED_MENSUAL_PACK&&<option value={UNIDENTIFIED_MENSUAL_PACK}>Paquete mensual sin identificar</option>}
                    {packages.length>0?packages.map(p=>(
                      <option key={p.id} value={String(p.id)}>{p.name}</option>
                    )):<><option value="mensual">📅 Mensual</option><option value="8">📦 8 clases</option></>}
                    <option value="otro">✏️ Otro</option>
                  </select>
                  {studentPacks[sid]?.pack==="otro"&&(
                    <input type="text" placeholder="Ej: 5 clases, Mensual..." value={studentPacks[sid]?.customLabel||""} onChange={e=>setStudentPacks(p=>({...p,[sid]:{...p[sid],customLabel:e.target.value}}))} style={{...iS,padding:"8px 10px",fontSize:12,marginTop:6}}/>
                  )}
                </div>
                {isExistingMensual?(
                  // Read-only: updateStudentPacks never applies an amount to an existing mensual combo
                  // (only cobroDia), and a per-period amount belongs to that period's payment in Cobros —
                  // an editable field here would silently discard whatever the coach typed.
                  <div>
                    <div style={{fontSize:10,fontWeight:700,color:C.mutedDark,marginBottom:4}}>MONTO BASE MENSUAL ({getCUR()})</div>
                    <div style={{...iS,padding:"8px 10px",fontSize:12,background:C.bg,color:C.mutedDark}}>{fmtMoney(isModernMensual(existingCombo)?getMontoVigente(existingCombo,TODAY_DATE.slice(0,7)):(existingCombo?.amount||0))}</div>
                    <div style={{fontSize:10,color:C.mutedDark,marginTop:3}}>Gestionar pagos y montos por período en Cobros</div>
                  </div>
                ):(
                <div>
                  <div style={{fontSize:10,fontWeight:700,color:C.mutedDark,marginBottom:4}}>MONTO ({getCUR()})</div>
                  <MoneyInput value={studentPacks[sid]?.amount||0} onChange={v=>{setStudentPacks(p=>({...p,[sid]:{...p[sid],amount:v}}));setChangedPacks(prev=>new Set([...prev,sid]));}} style={{...iS,padding:"8px 10px",fontSize:12}}/>
                </div>
                )}
                {isMensualSelection&&(
                  <div style={{gridColumn:"1/-1"}}>
                    <label style={{fontSize:11,color:C.blue2,fontWeight:700,display:"block",marginBottom:6}}>DÍA DE COBRO MENSUAL</label>
                    <DayOfMonthInput value={studentPacks[sid]?.cobroDia||defaultCobroDiaFor(cls)} onChange={n=>{
                      setStudentPacks(p=>({...p,[sid]:{...(p[sid]||{}),cobroDia:n}}));
                      setChangedPacks(prev=>new Set([...prev,sid]));
                    }} style={{...iS,padding:"8px 10px",fontSize:12}}/>
                    <div style={{fontSize:10,color:C.mutedDark,marginTop:3}}>El cobro se genera cada mes en este día</div>
                  </div>
                )}
                <div style={{gridColumn:"1/-1"}}>
                  <label style={{fontSize:11,color:C.blue2,fontWeight:700,display:"block",marginBottom:6}}>PAGO EFECTUADO</label>
                  {isExistingMensual?(
                    // Real payment state, read-only — mensualidades[] (Cobros/PagoModal) is the only
                    // place that can change it for a student who already belongs to the class.
                    <div style={{display:"flex",alignItems:"center",gap:8}}>
                      <span style={{fontSize:12,fontWeight:700,padding:"4px 10px",borderRadius:20,background:studentPacks[sid]?.paid?C.greenL:"#FFF3E0",color:studentPacks[sid]?.paid?C.green:"#E65100"}}>{studentPacks[sid]?.paid?"✓ Pagado":"⏳ Pendiente"}</span>
                      <span style={{fontSize:11,color:C.mutedDark,fontStyle:"italic"}}>Gestionar pago en Cobros</span>
                    </div>
                  ):(
                    <div style={{display:"flex",gap:12}}>
                      {[true,false].map(v=>{
                        const isPaidVal=studentPacks[sid]?.paid===true;
                        const isSelected=v===true?isPaidVal:!isPaidVal;
                        return (
                        <div key={String(v)} onClick={()=>setStudentPacks(p=>({...p,[sid]:{...p[sid],paid:v}}))} style={{display:"flex",alignItems:"center",gap:5,cursor:"pointer"}}>
                          <div style={{width:20,height:20,borderRadius:"50%",background:isSelected?"linear-gradient(135deg,#0D1B4B,#1A3DB5)":C.blueL,border:"2px solid "+(isSelected?C.blue2:C.border),display:"flex",alignItems:"center",justifyContent:"center"}}>{isSelected&&<div style={{width:7,height:7,borderRadius:"50%",background:C.white}}></div>}</div>
                          <span style={{fontSize:12,fontWeight:isSelected?700:500,color:isSelected?C.blue2:C.mutedDark}}>{v?"✓ Sí":"✗ No"}</span>
                        </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            </div>
            );})}
          <div style={{position:"relative",marginTop:4}}>
            <div style={{position:"absolute",left:12,top:"50%",transform:"translateY(-50%)",pointerEvents:"none"}}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={C.mutedDark} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            </div>
            <input value={query} onChange={e=>setQuery(e.target.value)} placeholder="Buscar alumno para agregar..." style={{width:"100%",padding:"11px 14px 11px 34px",borderRadius:12,border:"1.5px dashed "+C.blue2,fontSize:13,boxSizing:"border-box",background:C.blueL,color:C.text,outline:"none"}}/>
            {query&&<button onClick={()=>setQuery("")} style={{position:"absolute",right:10,top:"50%",transform:"translateY(-50%)",background:"none",border:"none",cursor:"pointer",color:C.mutedDark,fontSize:18}}>×</button>}
          </div>
          {query.trim().length>0&&(
            <div style={{background:C.white,borderRadius:12,border:"1.5px solid "+C.border,marginTop:4,overflow:"hidden"}}>
              {available.length===0
                ?<div style={{padding:"12px 14px",fontSize:13,color:C.mutedDark}}>No se encontraron alumnos</div>
                :available.map(s=>(
                  <div key={s.id} style={{display:"flex",alignItems:"center",gap:12,padding:"10px 14px",borderBottom:"1px solid "+C.border,cursor:"pointer"}} onClick={()=>{setClsSt(prev=>[...prev,s.id]);setStudentPacks(p=>({...p,[s.id]:{pack:"",amount:0,paid:false}}));setChangedPacks(prev=>new Set([...prev,s.id]));setQuery("");}}>
                    {s.photo?<img src={s.photo} style={{width:34,height:34,borderRadius:"50%",objectFit:"cover",flexShrink:0}}/>:<div style={{width:34,height:34,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:11,fontWeight:700,color:C.white,flexShrink:0}}>{(s.avatar||s.name?.slice(0,2)||"?").slice(0,2)}</div>}
                    <div style={{flex:1}}><div style={{fontWeight:600,fontSize:14,color:C.text}}>{s.name}</div></div>
                    <div style={{background:C.blue2,borderRadius:8,padding:"5px 12px",color:C.white,fontSize:12,fontWeight:700}}>+ Agregar</div>
                  </div>
                ))
              }
            </div>
          )}
        </div>
      </div>
      <div style={{flexShrink:0,padding:"12px 16px calc(16px + env(safe-area-inset-bottom,0px))",background:C.bg}}>
        <button onClick={()=>{
          // Enforced here, the actual save handler — never just the day-toggle buttons' own state,
          // the inline message below the day picker, or a disabled-button hint. If the professor
          // removed every day, the previous class (cls) is untouched: no onSave call, no occurrence
          // regeneration, no partial write of any kind. hasRecurringObligation is computed once at
          // render scope above (also drives the inline message), never duplicated here.
          if(hasRecurringObligation&&!hasValidClassDays(days)){
            alert(NO_VALID_CLASS_DAYS_MESSAGE);
            return;
          }
          // Regenerate occurrences if days changed OR if current occurrences are too few for the days selected
          let newOccurrences=cls.occurrences||[];
          const daysChanged=JSON.stringify(days)!==JSON.stringify(cls.days);
          const tooFewOccurrences=days.length>0&&newOccurrences.length<days.length*4; // less than ~1 month of classes
          if((daysChanged||tooFewOccurrences)&&hasValidClassDays(days)){
            // BUG-AGENDA-05 stage 0: regenerated from the selected date (or today, if later) only; every earlier date is
            // kept exactly, no past date is invented; horizon = the class end date or 6 months after the change point.
            // "Agregar día al combo": dates added to combos are not weekly days; never drop them (class.addedDates).
            newOccurrences=regenerateOccurrences({previous:cls.occurrences||[],dowSet:classDowSetFrom(days),fromDate:cls.date,todayDate:todayIso(),endDate:cls.endDate,addedDates:cls.addedDates,dateCancellations:cls.dateCancellations});
          }
          // Only send studentPacks for students the professor explicitly changed
          const filteredPacks={};
          changedPacks.forEach(sid=>{if(studentPacks[sid])filteredPacks[sid]=studentPacks[sid];});
          // The card's own state (paused, cancelled, reprogrammed, per-date flags) never travels with an edit.
          onSave({...editableFromCard(cls),title,court,days,time:t1,timeEnd:t2,students:clsSt,studentPacks:Object.keys(filteredPacks).length>0?filteredPacks:undefined,occurrences:newOccurrences});
        }} style={{width:"100%",padding:"15px",borderRadius:14,border:"none",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",color:C.white,fontSize:15,cursor:"pointer",fontWeight:800,marginBottom:10}}>Actualizar Clase</button>
        {confirmDeleteClass?(
          <div style={{padding:12,borderRadius:14,background:"#FFEBEE",border:"1px solid #FFCDD2",marginBottom:20}}>
            <div style={{fontSize:13,color:"#C62828",fontWeight:600,marginBottom:10,textAlign:"center"}}>¿Eliminar esta clase? Todas las instancias serán eliminadas del calendario.</div>
            <div style={{display:"flex",gap:8}}>
              <button onClick={()=>setConfirmDeleteClass(false)} style={{flex:1,padding:"12px",borderRadius:12,border:"1.5px solid "+C.border,background:C.white,cursor:"pointer",fontSize:13,color:C.mutedDark,fontWeight:700}}>Cancelar</button>
              <button onClick={()=>{onDelete&&onDelete(cls.id);onClose();}} style={{flex:1,padding:"12px",borderRadius:12,border:"none",background:"#C62828",color:C.white,cursor:"pointer",fontSize:13,fontWeight:800}}>Eliminar</button>
            </div>
          </div>
        ):(
          <button onClick={()=>setConfirmDeleteClass(true)} style={{width:"100%",padding:"15px",borderRadius:14,border:"none",background:"#FFF0F0",color:"#D32F2F",fontSize:15,cursor:"pointer",fontWeight:700,display:"flex",alignItems:"center",justifyContent:"center",gap:10,marginBottom:20}}>🗑 Eliminar Clase</button>
        )}
      </div>
      {showCreateStudent&&<NewStudentModal onClose={()=>setShowCreateStudent(false)} onSave={handleCreateStudent}/>}
    </div>
  );
  } catch(err) {
    console.error("EditClassScreen error:", err);
    return <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:99,background:"#fff",display:"flex",alignItems:"center",justifyContent:"center",flexDirection:"column",gap:16}}>
      <div style={{fontSize:16,color:"red"}}>Error: {err.message}</div>
      <button onClick={onClose} style={{padding:"12px 24px",borderRadius:12,border:"none",background:"#0D1B4B",color:"#fff",cursor:"pointer"}}>Cerrar</button>
    </div>;
  }
}

function ResumeModal({ cls, onClose, onResume, students=[], classes=[] }) {
  const [resumeDate,setResumeDate]=useState("");
  const [warning,setWarning]=useState("");
  const [submitting,setSubmitting]=useState(false);
  const [resumeIssue,setResumeIssue]=useState("");

  const studentId=(cls.students||[])[0];
  const student=students.find(s=>s.id===studentId);
  const combos=(student?.combos||[]).filter(c=>c.total>0&&c.packType!=="mensual");
  const lastCombo=combos[combos.length-1];

  // Count total paused dates in combo. Verification finding: a contracted
  // date reprogrammed forward (possibly through a chain) is never itself the
  // paused one — its EFFECTIVE terminal is. Resolve each contracted date's
  // chain and check cancelType at the terminal, not at the original date
  // (mirrors the same fix already applied to the pause interceptor's
  // allComboDates, via the same resolveComboDateStatus/resolveRescheduleChain
  // walk). Two different originals whose chains converge on the same
  // terminal must count once, not twice — the Set below dedupes that.
  // `compensated` (set by the _resuming branch after a real resume already
  // accounted for this terminal) excludes it from being counted again on a
  // later "Reanudar" click for the same already-resumed package — the
  // dateCancellations entry itself, and its "paused" history, are never
  // deleted or altered beyond that one flag.
  const dc=cls.dateCancellations||{};
  const pausedTerminals=new Set();
  (lastCombo?.dates||[]).forEach((d0)=>{
    const {terminal,cancelInfo,broken}=resolveComboDateStatus(dc,d0);
    if(broken||!terminal) return;
    if(cancelInfo&&cancelInfo.cancelType==="paused"&&!cancelInfo.compensated) pausedTerminals.add(terminal);
  });
  const pausedDates=[...pausedTerminals].sort();
  const pausedCount=pausedDates.length;
  const pausedStay=resumeDate?pausedDates.filter(d=>d<resumeDate):pausedDates;
  const pausedReturn=resumeDate?pausedDates.filter(d=>d>=resumeDate):[];
  const replacementCount=pausedStay.length;

  const validate=(date)=>{
    setResumeDate(date);
    if(!date){setWarning("");return;}
    // Check if there are already non-paused programmed dates after resume date.
    // Verification finding: comparing raw combo.dates strings against dc[d]
    // misreads a reprogrammed-away original as "still programmed on that
    // date" — resolve each contracted date to its effective terminal first;
    // only a terminal with no dateCancellations entry at all (a genuinely
    // live, unpaused class) counts as "already programmed after this date".
    // Informational only — does not gate handleConfirm/the button below.
    const existingAfter=(lastCombo?.dates||[]).filter(d0=>{
      const {terminal,cancelInfo,broken}=resolveComboDateStatus(dc,d0);
      if(broken||!terminal) return false;
      return terminal>=date&&cancelInfo===null;
    });
    if(existingAfter.length>0){
      setWarning("Ya existen "+existingAfter.length+" clases programadas para este paquete después de la fecha seleccionada. Revisa el calendario antes de continuar.");
    } else {
      setWarning("");
    }
  };

  // Maps runResumeOperation's structured result to a message this modal can
  // show without ever claiming success it hasn't verified. Only "completed"
  // closes the modal — every other outcome (noop aside, which reads as
  // "nothing to do" rather than a problem) keeps it open with a clear
  // explanation, so the coach never wonders whether Reanudar actually worked.
  const describeResumeIssue=(result)=>{
    if(!result) return "No se pudo confirmar la reanudación (sin respuesta). Intentá de nuevo.";
    if(result.status==="noop") return ""; // nothing to do — treated as success below, not an issue
    const where=result.key==="classes"?"la clase":result.key==="students"?"el paquete del alumno":"la operación";
    switch(result.status){
      case "conflict": return "Hay un cambio más reciente en "+where+" que todavía no se sincronizó. Revisá el aviso de sincronización y volvé a intentar.";
      case "retrying": return "La conexión falló al confirmar "+where+". Se reintentará solo en segundo plano — volvé a intentar en unos segundos.";
      case "pending": return "La pausa todavía no se reflejó localmente. Esperá un momento y volvé a intentar.";
      case "failed": case "timeout": case "cancelled": return "No se pudo confirmar "+where+" ("+result.status+"). Intentá de nuevo.";
      case "invalid-operation": return "No pudimos reanudar porque algunas fechas se superponen. No se realizó ningún cambio.";
      case "error": return result.reason==="no-free-dates"?"No se encontraron fechas libres para las clases de reemplazo.":"No se encontró a los alumnos de esta clase. Revisá el paquete antes de reintentar.";
      default: return "No se pudo confirmar la reanudación ("+result.status+"). Intentá de nuevo.";
    }
  };

  const handleConfirm=async()=>{
    if(!resumeDate||submitting) return; // guard against double-click while a previous confirm is still in flight
    setSubmitting(true);
    setResumeIssue("");
    // Verification finding: this used to fall back to "no paused date
    // precedes resumeDate? use ALL of them" — silently submitting
    // replacement dates the modal's OWN display (pausedStay/replacementCount
    // above) never showed the coach. pausedStay is exactly "dates before
    // resumeDate" with no fallback — submit precisely what's displayed, an
    // empty set included (case E: every paused date returns to Programada
    // with zero replacements, handled by runResumeOperation).
    const result=await onResume({cls,resumeDate,pausedCount:pausedStay.length,pausedDates:pausedStay});
    if(result&&(result.status==="completed"||result.status==="noop")){
      // Section 5: the date the coach just picked is never silently
      // dropped — if a resumeOperation already existed for these exact
      // paused dates (a retry after conflict/F5/another tab) with a
      // DIFFERENT resumeDate, that original date was the one actually
      // used (its already-generated replacement dates depend on it), and
      // that fact is surfaced here explicitly rather than staying quiet.
      if(result.resumeDateOverridden&&result.effectiveResumeDate){
        alert("Esta reanudación ya se había registrado con la fecha "+fmtDate(result.effectiveResumeDate)+". Se mantuvo esa fecha para no duplicar clases de reemplazo.");
      }
      onClose();
      return;
    }
    // Never close on conflict/retrying/failed/timeout/cancelled/pending/
    // error/undefined — the modal stays open and says exactly why, instead
    // of silently claiming a success that hasn't been verified.
    setSubmitting(false);
    setResumeIssue(describeResumeIssue(result));
  };

  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.5)",zIndex:999,display:"flex",alignItems:"flex-end"}}>
      <div style={{background:"#F5F7FF",borderRadius:"24px 24px 0 0",padding:"28px 20px",paddingBottom:"calc(40px + env(safe-area-inset-bottom, 34px))",width:"100%",maxHeight:"90vh",overflowY:"auto",boxSizing:"border-box"}}>
        <div style={{width:40,height:4,borderRadius:2,background:"#DDE3F0",margin:"0 auto 20px"}}></div>
        <div style={{fontWeight:900,fontSize:19,color:"#0D1B4B",marginBottom:4}}>▶ Reanudar paquete</div>
        <div style={{fontSize:13,color:"#6B7BAD",marginBottom:6}}>{cls.title}</div>
        <div style={{fontSize:12,color:"#E65100",background:"#FFF3E0",borderRadius:10,padding:"8px 12px",marginBottom:16,fontWeight:600}}>⏸ {resumeDate?replacementCount+" quedan pausadas · "+pausedReturn.length+" vuelven a Programada":pausedCount+" clases pausadas"}</div>

        {/* Paused dates list */}
        <div style={{marginBottom:16,maxHeight:120,overflowY:"auto"}}>
          {pausedDates.map((d,i)=>{
            const stays=!resumeDate||d<resumeDate;
            return (
              <div key={i} style={{display:"flex",alignItems:"center",gap:8,padding:"4px 0",fontSize:12,color:stays?"#E65100":"#2E7D32"}}>
                <div style={{width:6,height:6,borderRadius:"50%",background:stays?"#E65100":"#2E7D32",flexShrink:0}}></div>
                {fmtDate(d)} — {stays?"Pausada":"Vuelve a Programada"}
              </div>
            );
          })}
        </div>

        {/* Date picker */}
        <div style={{marginBottom:16}}>
          <label style={{fontSize:13,color:"#2E7D32",fontWeight:700,display:"block",marginBottom:6}}>Fecha de reanudación:</label>
          <input type="date" value={resumeDate} onChange={e=>validate(e.target.value)} style={{width:"100%",padding:"14px 12px",borderRadius:12,border:"none",fontSize:14,boxSizing:"border-box",background:"#E8F5E9",color:"#0D1B4B",outline:"none"}}/>
        </div>

        {/* Warning */}
        {warning&&(
          <div style={{background:"#FFF3E0",border:"1.5px solid #FFB74D",borderRadius:12,padding:"12px 14px",marginBottom:16,fontSize:12,color:"#E65100",lineHeight:1.4}}>
            ⚠️ {warning}
          </div>
        )}

        {/* Info */}
        {resumeDate&&!warning&&(
          <div style={{background:"#E8F5E9",borderRadius:12,padding:"12px 14px",marginBottom:16,fontSize:12,color:"#2E7D32",lineHeight:1.4}}>
            {replacementCount>0?(
              <span>Se generarán <b>{replacementCount} clases nuevas</b> al final del combo.{pausedReturn.length>0&&<span> Las {pausedReturn.length} fechas restantes volverán a Programada.</span>}</span>
            ):(
              <span>Todas las clases pausadas volverán a <b>Programada</b>. No se generarán clases nuevas.</span>
            )}
          </div>
        )}

        {/* Resume issue — never a silent failure; the modal stays open whenever this shows */}
        {resumeIssue&&(
          <div style={{background:"#FFF3E0",border:"1.5px solid #FFB74D",borderRadius:12,padding:"12px 14px",marginBottom:16,fontSize:12,color:"#E65100",lineHeight:1.4}}>
            ⚠️ {resumeIssue}
          </div>
        )}

        {/* Buttons */}
        <div style={{display:"flex",gap:10}}>
          <button onClick={onClose} disabled={submitting} style={{flex:1,padding:"14px",borderRadius:14,border:"1.5px solid #DDE3F0",background:"#fff",cursor:submitting?"not-allowed":"pointer",fontSize:14,color:"#6B7BAD",fontWeight:700,opacity:submitting?0.6:1}}>Cancelar</button>
          <button onClick={handleConfirm} disabled={!resumeDate||submitting} style={{flex:2,padding:"14px",borderRadius:14,border:"none",background:(!resumeDate||submitting)?"#ccc":"linear-gradient(135deg,#2E7D32,#43A047)",color:"#fff",cursor:(!resumeDate||submitting)?"not-allowed":"pointer",fontSize:14,fontWeight:800,opacity:(!resumeDate||submitting)?0.5:1}}>{submitting?"Reanudando…":"▶ Reanudar paquete"}</button>
        </div>
      </div>
    </div>
  );
}

function PauseModal({ cls, onClose, onPause }) {
  const [resumeDate,setResumeDate]=useState("");
  const [hasDate,setHasDate]=useState(false);
  const [noDate,setNoDate]=useState(false);
  const canConfirm=noDate||(hasDate&&resumeDate);
  const handleConfirm=()=>{
    try{
      if(noDate) onPause({cls,resumeDate:null});
      else if(hasDate&&resumeDate) onPause({cls,resumeDate});
    }catch(e){console.error("Pause error:",e);}
    onClose();
  };
  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.5)",zIndex:999,display:"flex",alignItems:"flex-end"}}>
      <div style={{background:"#F5F7FF",borderRadius:"24px 24px 0 0",padding:"28px 20px",paddingBottom:"calc(40px + env(safe-area-inset-bottom, 34px))",width:"100%",maxHeight:"90vh",overflowY:"auto",boxSizing:"border-box"}}>
        <div style={{width:40,height:4,borderRadius:2,background:"#DDE3F0",margin:"0 auto 20px"}}></div>
        <div style={{fontWeight:900,fontSize:19,color:"#0D1B4B",marginBottom:4}}>⏸ Pausar paquete</div>
        <div style={{fontSize:13,color:"#6B7BAD",marginBottom:16}}>{cls.title} · {fmtDate(cls.date)}</div>
        <label style={{fontSize:13,color:"#1565C0",fontWeight:700,display:"block",marginBottom:12}}>Reanudar el: (opcional)</label>
        <div onClick={()=>{setHasDate(true);setNoDate(false);}} style={{display:"flex",alignItems:"center",gap:10,padding:"14px 16px",borderRadius:12,border:"2px solid "+(hasDate?"#1565C0":"#DDE3F0"),background:hasDate?"#E3F2FD":"#fff",cursor:"pointer",marginBottom:8}}>
          <div style={{width:22,height:22,borderRadius:6,border:"2px solid "+(hasDate?"#1565C0":"#ccc"),background:hasDate?"#1565C0":"#fff",display:"flex",alignItems:"center",justifyContent:"center"}}>
            {hasDate&&<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>}
          </div>
          <span style={{fontSize:14,fontWeight:600,color:hasDate?"#1565C0":"#6B7BAD"}}>Tengo fecha de reanudación</span>
        </div>
        {hasDate&&(<div style={{marginBottom:8}}>
          <input type="date" value={resumeDate} onChange={e=>setResumeDate(e.target.value)} style={{width:"100%",padding:"14px 12px",borderRadius:12,border:"none",fontSize:14,boxSizing:"border-box",background:"#E3F2FD",color:"#0D1B4B",outline:"none"}}/>
          <div style={{fontSize:11,color:"#6B7BAD",marginTop:6}}>Selecciona la fecha en que el alumno regresa.</div>
        </div>)}
        <div onClick={()=>{setNoDate(true);setHasDate(false);setResumeDate("");}} style={{display:"flex",alignItems:"center",gap:10,padding:"14px 16px",borderRadius:12,border:"2px solid "+(noDate?"#E65100":"#DDE3F0"),background:noDate?"#FFF3E0":"#fff",cursor:"pointer",marginBottom:16}}>
          <div style={{width:22,height:22,borderRadius:6,border:"2px solid "+(noDate?"#E65100":"#ccc"),background:noDate?"#E65100":"#fff",display:"flex",alignItems:"center",justifyContent:"center"}}>
            {noDate&&<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>}
          </div>
          <span style={{fontSize:14,fontWeight:600,color:noDate?"#E65100":"#6B7BAD"}}>No tengo fecha de reanudación</span>
        </div>
        {hasDate&&resumeDate&&(<div style={{background:"#E8F5E9",borderRadius:12,padding:"12px 14px",marginBottom:16,fontSize:12,color:"#2E7D32"}}>El paquete se pausará desde <b>{fmtDate(cls.date)}</b> y se reanudará el <b>{fmtDate(resumeDate)}</b>. Las clases pausadas se agregarán al final del combo.</div>)}
        {noDate&&(<div style={{background:"#FFF3E0",borderRadius:12,padding:"12px 14px",marginBottom:16,fontSize:12,color:"#E65100"}}>El paquete quedará pausado indefinidamente. Podrás definir la fecha más adelante.</div>)}
        <div style={{display:"flex",gap:10}}>
          <button onClick={onClose} style={{flex:1,padding:"14px",borderRadius:14,border:"1.5px solid #DDE3F0",background:"#fff",cursor:"pointer",fontSize:14,color:"#6B7BAD",fontWeight:700}}>Cancelar</button>
          <button onClick={handleConfirm} disabled={!canConfirm} style={{flex:2,padding:"14px",borderRadius:14,border:"none",background:!canConfirm?"#ccc":"linear-gradient(135deg,#E65100,#FF8F00)",color:"#fff",cursor:!canConfirm?"not-allowed":"pointer",fontSize:14,fontWeight:800,opacity:!canConfirm?0.5:1}}>⏸ Pausar paquete</button>
        </div>
      </div>
    </div>
  );
}


// Secondary action of the reprogram panel ("Reprogramar luego", "Mover al final del paquete", "Volver…"):
// ONE style so every secondary button always matches (44px minimum touch target).
const reprogSecondaryBtnStyle=(active,disabled)=>({width:"100%",minHeight:44,padding:"10px",borderRadius:10,border:active?"2px solid #1565C0":"1.5px solid #90CAF9",background:active?"#E3F2FD":"#fff",color:"#1565C0",fontSize:12,cursor:disabled?"default":"pointer",fontWeight:700,...(disabled?{opacity:0.55}:{})});
// Three levels: (1) the "Reprogramar / Cancelar" button of the Agenda menu, (2) this window's "choose" stage
// ("Cancelar clase" | "Reprogramar"), (3) the "Reprogramar clase" panel. A class already A Reprogramar
// opens straight at level 3 as "Asignar fecha".
// "Agregar día al combo" (Agenda): pick a date, see the preview (date added, date removed per student, total and
// price unchanged), confirm. Nothing is written before the confirmation; the App re-validates the exact preview
// (signature) against the latest state right before writing.
function AddComboDayModal({ series, classes, students, onConfirm, onClose }) {
  const [date,setDate]=useState("");
  const [busy,setBusy]=useState(false);
  const plan=date?planComboDayAddition({classes,students,seriesId:series.id,date,todayDate:todayIso()}):null;
  const nameOf=(sid)=>(students.find(s=>s.id===sid)||{}).name||"Alumno";
  const confirm=async()=>{
    if(busy||!plan||!plan.ok) return;
    setBusy(true);
    try{
      const r=await onConfirm({seriesId:series.id,date,expected:plan.signature});
      if(r&&r.status==="completed") onClose();
      else alert(additionMessage(r&&r.reason,r));
    } finally { setBusy(false); }
  };
  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.5)",zIndex:999,display:"flex",alignItems:"flex-end"}} onClick={()=>!busy&&onClose()}>
      <div style={{background:"#F5F7FF",borderRadius:"24px 24px 0 0",padding:"24px 20px",paddingBottom:"calc(32px + env(safe-area-inset-bottom, 24px))",width:"100%",maxHeight:"90vh",overflowY:"auto",boxSizing:"border-box"}} onClick={e=>e.stopPropagation()}>
        <div style={{fontWeight:900,fontSize:19,color:"#0D1B4B",marginBottom:4}}>Agregar día al combo</div>
        <div style={{fontSize:13,color:"#6B7BAD",marginBottom:16}}>{series.title} · {series.time}</div>
        <label style={{fontSize:12,color:"#1565C0",fontWeight:700,display:"block",marginBottom:6}}>Nueva fecha</label>
        <input type="date" value={date} min={todayIso()} onChange={e=>setDate(e.target.value)} style={{width:"100%",padding:"12px",borderRadius:10,border:"none",fontSize:13,boxSizing:"border-box",background:"#E3F2FD",color:"#0D1B4B",marginBottom:12}}/>
        {plan&&!plan.ok&&<div role="alert" style={{fontSize:12,color:"#C62828",fontWeight:600,marginBottom:12}}>{additionMessage(plan.reason,plan)}</div>}
        {plan&&plan.ok&&(
          <div style={{background:"#fff",borderRadius:14,padding:"12px 14px",marginBottom:12,border:"1px solid #90CAF9",fontSize:13,color:"#0D1B4B"}}>
            {plan.affected.map(a=>(
              <div key={a.studentId} style={{marginBottom:plan.affected.length>1?10:0}}>
                {plan.affected.length>1&&<div style={{fontWeight:800,marginBottom:2}}>{nameOf(a.studentId)}</div>}
                <div><span style={{color:"#2E7D32",fontWeight:700}}>Se agrega: </span>{fmtDate(plan.date)}</div>
                <div><span style={{color:"#C62828",fontWeight:700}}>Se quita: </span>{fmtDate(a.removed)} <span style={{color:"#6B7BAD"}}>(última fecha futura del combo)</span></div>
                <div><span style={{color:"#6B7BAD"}}>Total: </span>{a.total} clases, sin cambios</div>
              </div>
            ))}
            <div style={{fontSize:12,color:"#6B7BAD",marginTop:8}}>El precio, los pagos y la asistencia no cambian.{plan.affected.length>1?" Se aplica a todos los alumnos de combo de la clase.":""}</div>
          </div>
        )}
        <button disabled={busy||!plan||!plan.ok} onClick={confirm} style={{width:"100%",padding:"14px",borderRadius:14,border:"none",background:(busy||!plan||!plan.ok)?"#ccc":"linear-gradient(135deg,#1565C0,#1976D2)",color:"#fff",fontSize:14,fontWeight:800,cursor:(busy||!plan||!plan.ok)?"default":"pointer",marginBottom:10}}>{busy?"Guardando…":"➕ Confirmar y agregar día"}</button>
        <button disabled={busy} onClick={onClose} style={{width:"100%",padding:"13px",borderRadius:14,border:"1.5px solid #DDE3F0",background:"#fff",color:"#6B7BAD",fontSize:14,fontWeight:700,cursor:"pointer"}}>Cancelar</button>
      </div>
    </div>
  );
}

function CancelReprogModal({ cls, onClose, onSave, students=[], onUpdateStudent, series, knownSeriesIds }) {
  const isAssigningDate0=cls.cancelled&&cls.cancelType==="cancelled_reprog"&&!cls.rescheduledTo;
  const [stage,setStage]=useState(isAssigningDate0?"reprog":"choose"); // "choose" | "reprog"
  const [selected,setSelected]=useState(isAssigningDate0?"reprog":null); // null, "cancel", "reprog"
  const [newDate,setNewDate]=useState("");
  // Stage 2.2: starts from the SERIES time — an origin date's own time is never carried to the destination automatically.
  const [newTime,setNewTime]=useState((series&&series.time)||cls.time||"08:00");

  const clsStudents=(cls.students||[]).map(id=>students.find(s=>s.id===id)).filter(Boolean);
  // Same recurrence signal used elsewhere (EditClassScreen's hasRecurringObligation): any
  // currently-assigned student whose resolved combo for THIS class isn't individual makes the
  // class recurring — a genuine single-date individual class (no such student) is never blocked
  // just for having days:[], preserving its exact current auto-suggest behavior below.
  const clsRealId0=cls._seriesId||cls.id;
  const isRecurringClass=clsStudents.some(st=>{
    const combo=resolveStudentComboForClass(st,clsRealId0,cls.date);
    return !!(combo&&combo.packType!=="individual");
  });
  const classDowSet=classDowSetFrom(cls.days);
  // Recurring + no valid weekday: an explicit no-calendar result, never a guessed "tomorrow" —
  // the exact fallback this session's fix eliminates from every other date generator. A
  // legitimate single-date individual class (isRecurringClass===false) keeps the pre-existing
  // "match any day" behavior for its own auto-suggestion, completely unchanged.
  const getNextClassDate=(fromDate)=>{
    if(isRecurringClass&&classDowSet.size===0) return {status:"no-calendar"};
    const d=new Date(fromDate+"T12:00:00");d.setDate(d.getDate()+1);
    for(let i=0;i<14;i++){
      if(classDowSet.size===0||classDowSet.has(d.getDay())) return {status:"ok",date:d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0")};
      d.setDate(d.getDate()+1);
    }
    return {status:"not-found"};
  };
  const nextAutoResult=getNextClassDate(cls.date);
  const isNoCalendar=nextAutoResult.status==="no-calendar";
  const nextAuto=nextAutoResult.status==="ok"?nextAutoResult.date:null;
  const targetDate=newDate||nextAuto;
  const targetLabel=targetDate?fmtDate(targetDate):null;

  const [reprogLater,setReprogLater]=useState(false);
  const isAssigningDate=cls.cancelled&&cls.cancelType==="cancelled_reprog"&&!cls.rescheduledTo;

  // "Mover al final del paquete": the target is only CALCULATED here (preview); nothing is written until
  // the user confirms, and handleSaveClass re-validates it against the latest state before writing.
  const [endChoice,setEndChoice]=useState(null); // {date,terminalDate} once the user picked it
  const [eopNote,setEopNote]=useState("");
  const savingRef=useRef(false);
  const eop=resolveEndOfPackageTarget({series,students,slotDate:cls.date,todayDate:TODAY_DATE,knownSeriesIds});
  const showEop=eop.ok||eop.reason==="no-slot"||eop.reason==="paused";
  const eopPaused=!eop.ok&&eop.reason==="paused";
  const pickEndOfPackage=()=>{
    setReprogLater(false); setNewDate("");
    if(eop.ok){ setEndChoice({date:eop.date,terminalDate:eop.terminalDate}); setEopNote(""); }
    else if(eop.reason==="no-slot") setEopNote("No hay un turno disponible después del paquete.");
  };

  // Prevention (BUG-AGENDA-03): a manual date that already carries another class or reprogramming of this series.
  const destConflict=selected==="reprog"&&newDate?rescheduleDestinationConflict({series,students,fromDate:cls.date,destination:newDate,knownSeriesIds}):null;

  const handleConfirm=()=>{
    // Re-checked here, the actual enforcement point — never just confirmDisabled above. A manual
    // newDate or "Mover al final del paquete" (its own independent target, unrelated to
    // getNextClassDate) always take priority and are never blocked by this; only a reprog attempt
    // that would have to fall back to the now-absent auto-suggested date is refused.
    if(selected==="reprog"&&!newDate&&!endChoice&&!reprogLater&&isNoCalendar){
      alert(NO_CALENDAR_REPROG_MESSAGE);
      return;
    }
    if(selected==="reprog"&&endChoice){
      if(savingRef.current) return;
      savingRef.current=true;
      // Same payload as a manual reprogramación, aimed at the slot's CURRENT terminal date; attendanceLog untouched.
      const r=onSave({...cls,date:endChoice.terminalDate,cancelled:true,cancelType:"cancelled_reprog",rescheduledTo:endChoice.date,rescheduled:true,applyToAll:false,_endOfPackage:endChoice.date},true);
      if(r&&r.status==="end-of-package-unavailable"){
        savingRef.current=false; setEndChoice(null); setEopNote("Ese turno ya no está disponible. Elegí otra fecha.");
        return;
      }
      onClose();
      return;
    }
    if(selected==="cancel"){
      onSave({...cls,cancelled:true,cancelType:"cancelled",rescheduledTo:null,applyToAll:false},true);
      onClose();
    } else if(selected==="reprog"&&reprogLater){
      onSave({...cls,cancelled:true,cancelType:"cancelled_reprog",rescheduledTo:null,applyToAll:false},true);
      onClose();
    } else if(selected==="reprog"&&newDate&&targetDate){
      if(destConflict){alert(fusedMessage(destConflict));return;}
      const oldDate=cls.date;
      const updatedLog=(cls.attendanceLog||[]).map(e=>e.date===oldDate?{...e,ausente_reprog:[],rescheduled_to:targetDate}:e);
      // Stage 2.2: the chosen time is saved for the destination date (class.occurrenceOverrides) when it is not the series one.
      const r=onSave({...cls,cancelled:true,cancelType:"cancelled_reprog",rescheduledTo:targetDate,rescheduled:true,attendanceLog:updatedLog,applyToAll:false,_destTime:newTime},true);
      if(r&&r.status==="reprog-destination-conflict"){alert(fusedMessage(r.reason));return;}
      // Combo dates are NOT changed — the original date stays as the billing slot
      // The rescheduled class appears on the new date as a normal class instance
      onClose();
    }
  };

  const confirmDisabled=stage==="choose"?selected!=="cancel":((!newDate&&!endChoice&&!reprogLater)||!!destConflict);
  // "Volver" at level 3 goes back to the choose stage (nothing is written); everywhere else it closes.
  const handleBack=()=>{
    if(stage==="reprog"&&!isAssigningDate){
      setStage("choose"); setSelected(null); setNewDate(""); setReprogLater(false); setEndChoice(null); setEopNote("");
      return;
    }
    onClose();
  };

  const handleReprogLater=()=>{
    onSave({...cls,cancelled:true,cancelType:"cancelled_reprog",rescheduledTo:null,applyToAll:false},true);
    onClose();
  };

  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.5)",zIndex:999,display:"flex",alignItems:"flex-end"}}>
      <div style={{background:"#F5F7FF",borderRadius:"24px 24px 0 0",padding:"28px 20px",paddingBottom:"calc(40px + env(safe-area-inset-bottom, 34px))",width:"100%",maxHeight:"90vh",overflowY:"auto",boxSizing:"border-box"}}>
        <div style={{width:40,height:4,borderRadius:2,background:"#DDE3F0",margin:"0 auto 20px"}}></div>
        <div style={{fontWeight:900,fontSize:19,color:"#0D1B4B",marginBottom:4}}>{stage==="choose"?"Reprogramar / Cancelar":isAssigningDate?"Asignar fecha":"Reprogramar clase"}</div>
        <div style={{fontSize:13,color:"#6B7BAD",marginBottom:20}}>{cls.title} · {fmtDate(cls.date)} · {cls.time}</div>

        {stage==="choose"?(
          <>
            {/* Level 2 — Option 1: Cancel (definitive cancellation, confirmed with the button below) */}
            <div onClick={()=>setSelected("cancel")} style={{display:"flex",alignItems:"center",gap:14,padding:"16px",borderRadius:14,border:"2px solid "+(selected==="cancel"?"#C62828":"#FFCDD2"),background:selected==="cancel"?"#FFF0F0":"#fff",marginBottom:10,cursor:"pointer",transition:"all 0.15s"}}>
              <div style={{width:22,height:22,borderRadius:"50%",border:"2px solid "+(selected==="cancel"?"#C62828":"#ccc"),display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                {selected==="cancel"&&<div style={{width:12,height:12,borderRadius:"50%",background:"#C62828"}}></div>}
              </div>
              <div style={{flex:1}}>
                <div style={{fontWeight:700,fontSize:14,color:"#C62828"}}>⛔ Cancelar clase</div>
                <div style={{fontSize:12,color:"#6B7BAD",marginTop:2}}>Se cancela y se cobra. Cuenta como realizada.</div>
              </div>
            </div>

            {/* Level 2 — Option 2: goes on to the "Reprogramar clase" panel (level 3) */}
            <div onClick={()=>{setSelected("reprog");setStage("reprog");}} style={{display:"flex",alignItems:"center",gap:14,padding:"16px",borderRadius:14,border:"2px solid #90CAF9",background:"#fff",marginBottom:10,cursor:"pointer",transition:"all 0.15s"}}>
              <div style={{width:22,height:22,borderRadius:"50%",border:"2px solid #ccc",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}></div>
              <div style={{flex:1}}>
                <div style={{fontWeight:700,fontSize:14,color:"#1565C0"}}>🔄 Reprogramar</div>
                <div style={{fontSize:12,color:"#6B7BAD",marginTop:2}}>La clase se reprogramará en otra fecha</div>
              </div>
            </div>
          </>
        ):(
          /* Level 3 — "Reprogramar clase": manual date, "Mover al final del paquete", "Reprogramar" (sin fecha) */
          <div style={{background:"#fff",borderRadius:14,padding:"16px",marginBottom:10,border:"1px solid #90CAF9"}}>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:12}}>
              <div>
                <label style={{fontSize:12,color:"#1565C0",fontWeight:700,display:"block",marginBottom:6}}>Nueva fecha</label>
                <input type="date" value={newDate} onChange={e=>{setNewDate(e.target.value);setEndChoice(null);setEopNote("");}} style={{width:"100%",padding:"12px",borderRadius:10,border:"none",fontSize:13,boxSizing:"border-box",background:"#E3F2FD",color:"#0D1B4B",outline:"none"}}/>
              </div>
              <div>
                <label style={{fontSize:12,color:"#1565C0",fontWeight:700,display:"block",marginBottom:6}}>Nueva hora</label>
                <input type="time" value={newTime} onChange={e=>setNewTime(e.target.value)} style={{width:"100%",padding:"12px",borderRadius:10,border:"none",fontSize:13,boxSizing:"border-box",background:"#E3F2FD",color:"#0D1B4B",outline:"none"}}/>
              </div>
            </div>
            {destConflict&&<div role="alert" style={{fontSize:12,color:"#C62828",fontWeight:600,marginBottom:10}}>{fusedMessage(destConflict)}</div>}
            {newDate&&targetLabel&&<div style={{fontSize:12,color:"#2E7D32",background:"#E8F5E9",borderRadius:10,padding:"10px 12px",marginBottom:10}}>📅 Se moverá al <b>{targetLabel}</b> a las <b>{newTime}</b></div>}
            {!newDate&&isNoCalendar&&<div style={{fontSize:12,color:"#E65100",background:"#FFF3E0",borderRadius:10,padding:"10px 12px",marginBottom:10}}>{NO_CALENDAR_REPROG_MESSAGE}</div>}
            <div style={{display:"flex",flexWrap:"wrap",gap:6,marginBottom:10}}>
              {clsStudents.map(st=>(
                <div key={st.id} style={{display:"flex",alignItems:"center",gap:4,background:"#E3F2FD",borderRadius:20,padding:"3px 8px 3px 4px",fontSize:11,color:"#1565C0",fontWeight:600}}>
                  <div style={{width:16,height:16,borderRadius:"50%",background:"#1565C0",display:"flex",alignItems:"center",justifyContent:"center",fontSize:7,color:"#fff",fontWeight:700}}>{st.avatar[0]}</div>
                  {st.name.split(" ")[0]}
                </div>
              ))}
            </div>
            {endChoice?(
              <div style={{display:"flex",flexDirection:"column",gap:8}}>
                <button onClick={handleConfirm} style={{width:"100%",minHeight:44,textAlign:"left",fontSize:12,color:"#2E7D32",background:"#E8F5E9",border:"none",borderRadius:10,padding:"10px 12px",cursor:"pointer"}}>📅 Se moverá al final del paquete: <b>{fmtDate(endChoice.date)}</b> a las <b>{cls.time}</b></button>
                <button onClick={()=>{setEndChoice(null);setEopNote("");}} style={reprogSecondaryBtnStyle(false,false)}>Volver a elegir fecha manualmente</button>
              </div>
            ):(
              <div style={{display:"flex",flexDirection:"column",gap:8}}>
                {!newDate&&showEop&&<button onClick={pickEndOfPackage} disabled={eopPaused} style={reprogSecondaryBtnStyle(false,eopPaused)}>Mover al final del paquete</button>}
                {!newDate&&eopPaused&&<div style={{fontSize:12,color:"#C62828"}}>No se puede mover al final mientras el paquete está pausado.</div>}
                {!newDate&&eopNote&&<div style={{fontSize:12,color:"#C62828"}}>{eopNote}</div>}
                {!isAssigningDate&&<button onClick={()=>setReprogLater(!reprogLater)} style={reprogSecondaryBtnStyle(reprogLater,false)}>
                  {reprogLater?"✓ ":""}Reprogramar luego (Sin Fechas)
                </button>}
              </div>
            )}
          </div>
        )}

        {/* Confirm + Back buttons */}
        <div style={{display:"flex",gap:10,marginTop:6}}>
          <button onClick={handleBack} style={{flex:1,padding:"14px",borderRadius:14,border:"1.5px solid #DDE3F0",background:"#fff",cursor:"pointer",fontSize:14,color:"#6B7BAD",fontWeight:700}}>Volver</button>
          <button onClick={handleConfirm} disabled={confirmDisabled} style={{flex:2,padding:"14px",borderRadius:14,border:"none",background:selected==="cancel"?"linear-gradient(135deg,#C62828,#E53935)":confirmDisabled?"#ccc":"linear-gradient(135deg,#1565C0,#42A5F5)",color:"#fff",cursor:confirmDisabled?"not-allowed":"pointer",fontSize:14,fontWeight:800,opacity:confirmDisabled?0.5:1}}>
            {selected==="cancel"?"⛔ Confirmar cancelación":stage==="choose"?"Elegí una opción":isAssigningDate?"📅 Asignar fecha":reprogLater?"🕐 Confirmar sin fecha":"🗓️ Confirmar reprogramación"}
          </button>
        </div>
      </div>
    </div>
  );
}

// "Volver a fecha original" panel of an ORIGINAL reprogrammed Agenda card (month and week share it). Eligibility is
// re-read on every render with a fresh "today"; confirming re-validates again in handleSaveClass.
function RevertReprogModal({ cls, series, students=[], onClose, onSave, isSettled }) {
  const [confirming,setConfirming]=useState(false);
  const [note,setNote]=useState("");
  const savingRef=useRef(false);
  const rv=resolveRevertReprogTarget({series,students,originDate:cls.date,todayDate:todayIso()});
  const pending=!!isSettled&&!isSettled();
  const canRevert=rv.ok&&!pending;
  const reason=rv.ok?(pending?"write-pending":null):rv.reason;
  const origin=cls.date;
  const dest=rv.destDate||cls.rescheduledTo||null;
  const names=(series&&series.students||[]).map(id=>students.find(s=>s.id===id)).filter(Boolean);
  const handleConfirm=()=>{
    if(savingRef.current) return;
    savingRef.current=true;
    const r=onSave({_seriesId:cls._seriesId||cls.id,date:origin,_revertReprog:{origin,dest}},true);
    if(r&&r.status==="revert-unavailable"){
      savingRef.current=false; setConfirming(false); setNote(revertReprogMessage(r.reason));
      return;
    }
    onClose();
  };
  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.45)",zIndex:99,display:"flex",alignItems:"center",justifyContent:"center",padding:"0 16px"}} onClick={onClose}>
      <div style={{background:C.white,borderRadius:24,padding:"20px 20px 24px",width:"100%",boxShadow:"0 20px 60px rgba(0,0,0,0.25)"}} onClick={e=>e.stopPropagation()}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:12}}>
          <div>
            <div style={{fontWeight:900,fontSize:20,color:C.text}}>{cls.title}</div>
            <div style={{fontSize:13,color:C.mutedDark,marginTop:2}}>{cls.time+(cls.timeEnd?" – "+cls.timeEnd:"")} · {cls.court}</div>
          </div>
          <button onClick={onClose} style={{width:36,height:36,borderRadius:"50%",background:C.bg,border:"none",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={C.mutedDark} strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>
        {dest&&<div style={{fontSize:12,color:"#2E7D32",marginBottom:10}}>📅 Reprogramada al {fmtDate(dest)}</div>}
        <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:18}}>
          {names.map(st=>(
            <div key={st.id} style={{display:"flex",alignItems:"center",gap:5,background:C.blueL,borderRadius:20,padding:"4px 10px 4px 4px"}}>
              <div style={{width:22,height:22,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:9,fontWeight:800,color:C.white}}>{st.avatar[0]}</div>
              <span style={{fontSize:12,color:C.blue2,fontWeight:700}}>{st.name.split(" ")[0]}</span>
            </div>
          ))}
        </div>
        {confirming&&canRevert?(
          <>
            <div style={{fontSize:13,color:C.text,marginBottom:6,fontWeight:600}}>La clase dejará {fmtDate(dest)} y volverá a {fmtDate(origin)}.</div>
            <div style={{fontSize:12,color:C.mutedDark,marginBottom:14}}>Alumnos: {names.map(st=>st.name).join(", ")}</div>
            <div style={{display:"flex",gap:10}}>
              <button onClick={()=>setConfirming(false)} style={{flex:1,padding:"13px",borderRadius:14,border:"1.5px solid #DDE3F0",background:"#fff",cursor:"pointer",fontSize:13,color:"#6B7BAD",fontWeight:700}}>Cancelar</button>
              <button onClick={handleConfirm} style={{flex:2,padding:"13px",borderRadius:14,border:"none",background:"linear-gradient(135deg,#1565C0,#42A5F5)",color:"#fff",cursor:"pointer",fontSize:13,fontWeight:800}}>Confirmar</button>
            </div>
          </>
        ):(
          <>
            <button onClick={canRevert?()=>{setNote("");setConfirming(true);}:null} disabled={!canRevert} style={{width:"100%",display:"flex",alignItems:"center",justifyContent:"center",gap:8,padding:"13px",borderRadius:14,border:"none",background:canRevert?"linear-gradient(135deg,#1565C0,#42A5F5)":"#E0E0E0",color:canRevert?"#fff":"#9E9E9E",fontSize:13,cursor:canRevert?"pointer":"not-allowed",fontWeight:700,boxShadow:canRevert?"0 4px 12px rgba(0,0,0,0.15)":"none"}}>
              ↩ Volver a fecha original{canRevert?"":" 🔒"}
            </button>
            {(reason||note)&&<div style={{fontSize:12,color:"#C62828",marginTop:10}}>{note||revertReprogMessage(reason)}</div>}
          </>
        )}
      </div>
    </div>
  );
}

function ReprogModal({ cls, onClose, onSave, students=[], onUpdateStudent }) {
  const [newDate,setNewDate]=useState("");
  const [newTime,setNewTime]=useState(cls.time||"08:00");
  const [notified,setNotified]=useState(false);
  const mN=["Enero","Febrero","Marzo","Abril","Mayo","Junio","Julio","Agosto","Septiembre","Octubre","Noviembre","Diciembre"];

  const currentDate=new Date(cls.date+"T12:00:00");
  const currentLabel=currentDate.getDate()+" de "+mN[currentDate.getMonth()]+" "+currentDate.getFullYear();

  const clsStudents=(cls.students||[]).map(id=>students.find(s=>s.id===id)).filter(Boolean);
  // Same recurrence signal as CancelReprogModal: any currently-assigned student whose resolved
  // combo for THIS class isn't individual makes the class recurring. A genuine single-date
  // individual class keeps its exact current auto-suggest behavior below, unchanged.
  const clsRealId0=cls._seriesId||cls.id;
  const isRecurringClass=clsStudents.some(st=>{
    const combo=resolveStudentComboForClass(st,clsRealId0,cls.date);
    return !!(combo&&combo.packType!=="individual");
  });
  const classDowSet=classDowSetFrom(cls.days);
  // Recurring + no valid weekday: an explicit no-calendar result, never a guessed "tomorrow" that
  // — unlike CancelReprogModal — this component's handleConfirm actually WRITES as the new class
  // date when the coach never picks a manual one. targetDate below becomes null in that case,
  // which the pre-existing `if(!targetDate) return;` guard in handleConfirm already refuses.
  const getNextClassDate=(fromDate)=>{
    if(isRecurringClass&&classDowSet.size===0) return {status:"no-calendar"};
    const d=new Date(fromDate+"T12:00:00");
    d.setDate(d.getDate()+1);
    for(let i=0;i<14;i++){
      if(classDowSet.size===0||classDowSet.has(d.getDay())){
        return {status:"ok",date:d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0")};
      }
      d.setDate(d.getDate()+1);
    }
    return {status:"not-found"};
  };

  const nextAutoResult=getNextClassDate(cls.date);
  const isNoCalendar=nextAutoResult.status==="no-calendar";
  const nextAuto=nextAutoResult.status==="ok"?nextAutoResult.date:null;
  const targetDate=newDate||nextAuto;
  const targetDateObj=targetDate?new Date(targetDate+"T12:00:00"):null;
  const targetLabel=targetDateObj?targetDateObj.getDate()+" de "+mN[targetDateObj.getMonth()]+" "+targetDateObj.getFullYear():null;

  const handleNotify=()=>{
    // Mark as notified — in a real app this would send messages
    setNotified(true);
  };

  const handleConfirm=()=>{
    // Re-checked here, the actual enforcement point — never just the disabled-ness of a button.
    // isNoCalendar with no manual newDate means targetDate is already null, so the existing
    // `!targetDate` guard below refuses the write on its own; this branch only exists to show the
    // comprehensible message instead of silently doing nothing.
    if(!newDate&&isNoCalendar){ alert(NO_CALENDAR_REPROG_MESSAGE); return; }
    if(!targetDate) return;
    const oldDate=cls.date;
    const updatedLog=(cls.attendanceLog||[]).map(e=>
      e.date===oldDate?{...e,ausente_reprog:[],rescheduled_to:targetDate}:e
    );
    if(cls.cancelled){
      // Move the cancelled class to the new date (don't keep it in old date)
      const updatedClass={...cls, date:targetDate, time:newTime, cancelled:false, rescheduled:true, attendanceLog:updatedLog};
      onSave(updatedClass, false, null);
    } else {
      // ausente_reprog: move the class to new date
      onSave({...cls, date:targetDate, time:newTime, rescheduled:true, attendanceLog:updatedLog});
    }
    // Update student combo dates
    if(onUpdateStudent){
      clsStudents.forEach(s=>{
        const updatedCombos=s.combos.map(c=>{
          if(!c.dates) return c;
          const idx=c.dates.indexOf(oldDate);
          if(idx===-1) return c;
          const newDates=[...c.dates];
          newDates[idx]=targetDate;
          newDates.sort();
          return {...c,dates:newDates};
        });
        if(JSON.stringify(updatedCombos)!==JSON.stringify(s.combos)){
          onUpdateStudent({...s,combos:updatedCombos});
        }
      });
    }
  };

  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.55)",zIndex:500,display:"flex",alignItems:"flex-end"}}>
      <div style={{background:C.white,borderRadius:"24px 24px 0 0",padding:"24px 20px",paddingBottom:"calc(140px + env(safe-area-inset-bottom, 34px))",width:"100%",maxHeight:"90vh",overflowY:"auto",boxSizing:"border-box"}}>
        <div style={{fontWeight:900,fontSize:20,color:C.text,marginBottom:4}}>Reprogramar clase</div>
        <div style={{fontSize:13,color:C.mutedDark,marginBottom:20}}>{cls.title} · actualmente {currentLabel} {cls.time}</div>

        {/* Date + Time row */}
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:10}}>
          <div>
            <label style={{fontSize:13,color:C.blue,fontWeight:700,display:"block",marginBottom:6}}>Nueva fecha</label>
            <input type="date" value={newDate} onChange={e=>setNewDate(e.target.value)} style={{width:"100%",padding:"13px 12px",borderRadius:12,border:"none",fontSize:13,boxSizing:"border-box",background:C.blueL,color:C.text,outline:"none",cursor:"pointer"}}/>
          </div>
          <div>
            <label style={{fontSize:13,color:C.blue,fontWeight:700,display:"block",marginBottom:6}}>Nueva hora</label>
            <input type="time" value={newTime} onChange={e=>setNewTime(e.target.value)} style={{width:"100%",padding:"13px 12px",borderRadius:12,border:"none",fontSize:13,boxSizing:"border-box",background:C.blueL,color:C.text,outline:"none",cursor:"pointer"}}/>
          </div>
        </div>

        {/* Info box */}
        <div style={{background:"#FFF8E1",borderRadius:12,padding:"12px 14px",marginBottom:16,display:"flex",gap:10,alignItems:"flex-start"}}>
          <span style={{fontSize:16,flexShrink:0}}>💡</span>
          <div style={{fontSize:12,color:"#E65100",lineHeight:1.5}}>
            {targetLabel
              ?<>La clase se moverá al <b>{targetLabel}</b> a las <b>{newTime}</b>. Las fechas del combo en Cobros se actualizarán.</>
              :isNoCalendar?NO_CALENDAR_REPROG_MESSAGE:"Elegí una nueva fecha o se usará la siguiente clase programada."
            }
          </div>
        </div>

        {/* Notify students */}
        <div style={{background:notified?C.greenL:C.blueL,borderRadius:12,padding:"12px 14px",marginBottom:20}}>
          <div style={{fontSize:13,fontWeight:700,color:notified?C.green:C.text,marginBottom:8}}>
            {notified?"✓ Alumnos notificados":"Informar a los alumnos"}
          </div>
          {!notified&&(
            <>
              <div style={{display:"flex",flexWrap:"wrap",gap:6,marginBottom:10}}>
                {clsStudents.map(st=>(
                  <div key={st.id} style={{display:"flex",alignItems:"center",gap:5,background:C.white,borderRadius:20,padding:"4px 10px 4px 6px",fontSize:12,color:C.blue2,fontWeight:600}}>
                    <div style={{width:18,height:18,borderRadius:"50%",background:C.blue2,display:"flex",alignItems:"center",justifyContent:"center",fontSize:8,color:C.white,fontWeight:700}}>{st.avatar[0]}</div>
                    {st.name.split(" ")[0]}
                  </div>
                ))}
              </div>
              <div style={{fontSize:11,color:C.mutedDark,marginBottom:10,fontStyle:"italic"}}>
                {targetLabel?`"⚠️ Clase reprogramada al ${targetLabel} a las ${newTime}"`:'"⚠️ Tu clase fue reprogramada"'}
              </div>
              <button onClick={handleNotify} style={{width:"100%",padding:"10px",borderRadius:10,border:"none",background:"linear-gradient(135deg,#FF8F00,#FFA726)",color:"#fff",fontSize:13,cursor:"pointer",fontWeight:800}}>
                📲 Enviar alerta a alumnos
              </button>
            </>
          )}
          {notified&&(
            <div style={{fontSize:12,color:C.green}}>Se envió un mensaje y alerta a {clsStudents.length} alumno{clsStudents.length!==1?"s":""}.</div>
          )}
        </div>

        <div style={{display:"flex",gap:10}}>
          <button onClick={onClose} style={{flex:1,padding:"14px",borderRadius:14,border:"1.5px solid "+C.border,background:C.white,cursor:"pointer",fontSize:14,color:C.mutedDark,fontWeight:700}}>Cancelar</button>
          <button onClick={handleConfirm} style={{flex:2,padding:"14px",borderRadius:14,border:"none",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",color:C.white,cursor:"pointer",fontSize:14,fontWeight:800}}>Confirmar</button>
        </div>
      </div>
    </div>
  );
}

// Registro de Asistencia report — ONE model, ONE PNG renderer, shared by the header's Descargar and
// Compartir (preview modal) so both produce the exact same file. Read-only: nothing here calls
// onAttendance/onUpdate/onSave, so downloading, sharing, opening or cancelling cannot write anything.
const ATT_REPORT_WEEKDAYS=["Domingo","Lunes","Martes","Miércoles","Jueves","Viernes","Sábado"];
const ATT_REPORT_MONTHS_SHORT=["Ene","Feb","Mar","Abr","May","Jun","Jul","Ago","Sep","Oct","Nov","Dic"];
const ATT_REPORT_DESIGN_W=440;
// Weekday/month come from the calendar date string itself (UTC math), never from the device timezone.
const attReportParts=(ds)=>{
  const [y,m,d]=ds.split("-").map(Number);
  return {short:d+" "+ATT_REPORT_MONTHS_SHORT[m-1]+" "+y,weekday:ATT_REPORT_WEEKDAYS[new Date(Date.UTC(y,m-1,d)).getUTCDay()],monthLabel:MONTHS[m-1].toUpperCase()+" "+y};
};

// attLogs = the rows Registro de Asistencia renders. "Presente" is whatever that screen marks as
// presente (status==="presente"); nothing here re-interprets it. Deduped per real occurrence (series id
// + date), newest first, same-day classes by time then name, grouped by month (newest first).
function buildAttendanceReport(attLogs) {
  const seen=new Set();
  const rows=[];
  attLogs.forEach(l=>{
    if(l.status!=="presente") return;
    const k=l.cid+"|"+l.date;
    if(seen.has(k)) return;
    seen.add(k);
    rows.push({date:l.date,className:l.className||"",time:l.time||""});
  });
  rows.sort((a,b)=>b.date.localeCompare(a.date)||a.time.localeCompare(b.time)||a.className.localeCompare(b.className));
  const groups=[];
  rows.forEach(r=>{
    const p=attReportParts(r.date);
    const row={short:p.short,weekday:p.weekday,className:r.className};
    const last=groups[groups.length-1];
    if(last&&last.label===p.monthLabel) last.rows.push(row); else groups.push({label:p.monthLabel,rows:[row]});
  });
  return {total:rows.length,groups};
}

// The only canvas renderer of the report (Descargar and Compartir both use it).
function renderAttendanceReportBlob(studentName, report) {
  return new Promise((resolve,reject)=>{
    const W=720, PAD=32, XD=150, XC=250, XS=590;
    const canvas=document.createElement("canvas");
    const wrap=(ctx,text,maxW)=>{
      const out=[]; let cur="";
      const push=(w)=>{ // hard-break a single word wider than maxW
        let chunk="";
        for(const ch of w){ if(ctx.measureText(chunk+ch).width>maxW&&chunk){out.push(chunk);chunk=ch;} else chunk+=ch; }
        return chunk;
      };
      String(text).split(/\s+/).filter(Boolean).forEach(w=>{
        const next=cur?cur+" "+w:w;
        if(ctx.measureText(next).width<=maxW) cur=next;
        else { if(cur) out.push(cur); cur=ctx.measureText(w).width>maxW?push(w):w; }
      });
      if(cur) out.push(cur);
      return out.length?out:[""];
    };
    const m=canvas.getContext("2d");
    m.font="bold 26px Arial"; const nameLines=wrap(m,studentName||"",W-2*PAD);
    m.font="13px Arial";
    const layout=report.groups.map(g=>g.rows.map(r=>{const lines=wrap(m,r.className,XS-XC-12);return {lines,h:Math.max(44,27+(lines.length-1)*18+17)};}));
    const headerH=48+(nameLines.length-1)*32+30+22+26;
    const COLH=30, BARH=32;
    const bodyH=layout.reduce((a,g)=>a+BARH+g.reduce((b,r)=>b+r.h,0),0);
    const canvasH=headerH+COLH+bodyH+56;
    const S=W*canvasH*4>16000000?1:2; // stay under mobile canvas-area limits on very long histories
    canvas.width=W*S; canvas.height=canvasH*S;
    const ctx=canvas.getContext("2d");
    ctx.scale(S,S);
    ctx.fillStyle="#ffffff"; ctx.fillRect(0,0,W,canvasH);
    const grad=ctx.createLinearGradient(0,0,W,headerH);
    grad.addColorStop(0,"#0D1B4B"); grad.addColorStop(1,"#1A3DB5");
    ctx.fillStyle=grad; ctx.fillRect(0,0,W,headerH);
    ctx.textAlign="left";
    ctx.fillStyle="#ffffff"; ctx.font="bold 26px Arial";
    nameLines.forEach((ln,i)=>ctx.fillText(ln,PAD,48+i*32));
    const sy=48+(nameLines.length-1)*32+30;
    ctx.fillStyle="rgba(255,255,255,0.75)"; ctx.font="15px Arial";
    ctx.fillText("Registro de Asistencia · izicoach",PAD,sy);
    ctx.fillStyle="rgba(255,255,255,0.65)"; ctx.font="13px Arial";
    ctx.fillText("Total: "+report.total+" clase"+(report.total!==1?"s":"")+" asistida"+(report.total!==1?"s":""),PAD,sy+22);
    ctx.fillStyle="#EEF2FF"; ctx.fillRect(0,headerH,W,COLH);
    ctx.fillStyle="#0D1B4B"; ctx.font="bold 11px Arial";
    ctx.fillText("FECHA",PAD,headerH+19); ctx.fillText("DÍA",XD,headerH+19); ctx.fillText("CLASE",XC,headerH+19); ctx.fillText("ESTADO",XS,headerH+19);
    let y=headerH+COLH;
    report.groups.forEach((g,gi)=>{
      ctx.fillStyle="#1F5391"; ctx.fillRect(0,y,W,BARH);
      ctx.fillStyle="#ffffff"; ctx.font="bold 13px Arial"; ctx.textAlign="left";
      ctx.fillText(g.label.split("").join(String.fromCharCode(8202)),PAD,y+21);
      y+=BARH;
      g.rows.forEach((r,ri)=>{
        const {lines,h}=layout[gi][ri];
        ctx.fillStyle=ri%2===0?"#F8F9FF":"#ffffff"; ctx.fillRect(0,y,W,h);
        ctx.fillStyle="#0D1B4B"; ctx.font="13px Arial";
        ctx.fillText(r.short,PAD,y+27); ctx.fillText(r.weekday,XD,y+27);
        lines.forEach((ln,li)=>ctx.fillText(ln,XC,y+27+li*18));
        ctx.fillStyle="#EDFBEC";
        ctx.beginPath(); ctx.roundRect(XS,y+11,W-PAD-XS,22,11); ctx.fill();
        ctx.fillStyle="#2E7D32"; ctx.font="bold 12px Arial"; ctx.textAlign="center";
        ctx.fillText("✓ Presente",XS+(W-PAD-XS)/2,y+27); ctx.textAlign="left";
        ctx.strokeStyle="#EEF2FF"; ctx.lineWidth=1;
        ctx.beginPath(); ctx.moveTo(0,y+h); ctx.lineTo(W,y+h); ctx.stroke();
        y+=h;
      });
    });
    ctx.textAlign="center"; ctx.fillStyle="#9BACCB"; ctx.font="bold 12px Arial";
    ctx.fillText("izicoach",W/2,canvasH-22);
    canvas.toBlob(b=>b?resolve(b):reject(new Error("toBlob")),"image/png");
  });
}

const attReportFileName=(studentName)=>"registro-asistencia-"+((studentName||"alumno").normalize("NFD").replace(/[̀-ͯ]/g,"").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"")||"alumno")+".png";

function saveAttendanceBlob(blob, fileName) {
  const url=URL.createObjectURL(blob);
  const a=document.createElement("a");
  a.href=url; a.download=fileName;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

// Web Share with the file when supported; otherwise (or on a non-cancel share failure) download it.
async function shareAttendanceBlob(blob, fileName) {
  const file=new File([blob],fileName,{type:"image/png"});
  if(navigator.share&&navigator.canShare&&navigator.canShare({files:[file]})){
    try{
      await navigator.share({files:[file],title:"Registro de Asistencia"});
      return;
    }catch(e){
      if(e&&e.name==="AbortError") return; // user dismissed the native sheet — not an error
    }
  }
  saveAttendanceBlob(blob,fileName);
}

// One busy guard for both controls, so a download and a share can never run at the same time.
function useAttendanceReportExport(studentName, report) {
  const [busy,setBusy]=useState(false);
  const busyRef=useRef(false);
  const [error,setError]=useState("");
  const run=async(deliver)=>{
    if(busyRef.current||!report.total) return;
    busyRef.current=true; setBusy(true); setError("");
    try{
      const blob=await renderAttendanceReportBlob(studentName,report);
      await deliver(blob,attReportFileName(studentName));
    }catch{
      setError("No se pudo generar la imagen. Intentá de nuevo.");
    }finally{
      busyRef.current=false; setBusy(false);
    }
  };
  return {busy,error,download:()=>run(saveAttendanceBlob),share:()=>run(shareAttendanceBlob)};
}

// Preview of the same report model (the PNG is drawn by renderAttendanceReportBlob, not from this DOM).
function AttendanceReceiptModal({ studentName, report, busy, error, onShare, onClose }) {
  const scrollRef=useRef(null);
  const innerRef=useRef(null);
  const [fit,setFit]=useState({scale:1,h:null});

  // The card keeps its designed width and is scaled as a whole to fit narrow screens.
  useLayoutEffect(()=>{
    const measure=()=>{
      if(!scrollRef.current||!innerRef.current) return;
      const scale=Math.min(1,scrollRef.current.clientWidth/ATT_REPORT_DESIGN_W);
      setFit({scale,h:innerRef.current.offsetHeight*scale});
    };
    measure();
    window.addEventListener("resize",measure);
    return ()=>window.removeEventListener("resize",measure);
  },[report]);

  const COLS="92px 76px 1fr 74px";
  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.6)",zIndex:1099,display:"flex",alignItems:"center",justifyContent:"center",padding:"0 20px"}} onClick={onClose}>
      <div style={{width:"100%",maxWidth:ATT_REPORT_DESIGN_W,maxHeight:"100%",display:"flex",flexDirection:"column",padding:"16px 0",boxSizing:"border-box"}} onClick={e=>e.stopPropagation()}>
        <div ref={scrollRef} style={{flex:"0 1 auto",minHeight:0,overflowY:"auto",scrollbarGutter:"stable",borderRadius:20,boxShadow:"0 20px 60px rgba(0,0,0,0.3)",background:"#fff"}}>
          <div style={{width:"100%",height:fit.h==null?undefined:fit.h,overflow:"hidden"}}>
            <div ref={innerRef} style={{width:ATT_REPORT_DESIGN_W,background:"#fff",textAlign:"left",transform:"scale("+fit.scale+")",transformOrigin:"top left"}}>
              <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"20px 20px 22px"}}>
                <div style={{fontSize:22,fontWeight:800,color:"#fff",lineHeight:1.2,overflowWrap:"anywhere"}}>{studentName}</div>
                <div style={{fontSize:13,color:"rgba(255,255,255,0.75)",marginTop:6}}>Registro de Asistencia · izicoach</div>
                <div style={{fontSize:12,color:"rgba(255,255,255,0.65)",marginTop:3}}>{"Total: "+report.total+" clase"+(report.total!==1?"s":"")+" asistida"+(report.total!==1?"s":"")}</div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:COLS,padding:"8px 16px",background:"#EEF2FF",fontSize:11,fontWeight:700,color:"#0D1B4B"}}>
                <div>FECHA</div><div>DÍA</div><div>CLASE</div><div>ESTADO</div>
              </div>
              {report.groups.map(g=>(
                <div key={g.label}>
                  <div style={{background:"#1F5391",color:"#fff",padding:"8px 16px",fontSize:12,fontWeight:800,letterSpacing:2}}>{g.label}</div>
                  {g.rows.map((r,i)=>(
                    <div key={i} style={{display:"grid",gridTemplateColumns:COLS,alignItems:"center",padding:"12px 16px",background:i%2===0?"#F8F9FF":"#fff",borderBottom:"1px solid #EEF2FF",fontSize:13,color:"#0D1B4B"}}>
                      <div>{r.short}</div>
                      <div>{r.weekday}</div>
                      <div style={{minWidth:0,overflowWrap:"anywhere",paddingRight:8}}>{r.className}</div>
                      <div style={{fontSize:11,fontWeight:700,color:"#2E7D32",background:"#EDFBEC",borderRadius:11,padding:"3px 0",textAlign:"center"}}>✓ Presente</div>
                    </div>
                  ))}
                </div>
              ))}
              <div style={{textAlign:"center",padding:"16px 0 18px",fontSize:11,color:"#9BACCB",fontWeight:700,letterSpacing:1}}>izicoach</div>
            </div>
          </div>
        </div>
        {error&&<div style={{marginTop:10,fontSize:12,fontWeight:600,color:"#fff",textAlign:"center"}}>{error}</div>}
        <div style={{display:"flex",gap:10,marginTop:12,flexShrink:0}}>
          <button onClick={onClose} style={{flex:1,padding:"13px",borderRadius:12,border:"none",background:"rgba(255,255,255,0.2)",color:"#fff",cursor:"pointer",fontSize:14,fontWeight:700}}>Cerrar</button>
          <button onClick={onShare} disabled={busy} style={{flex:2,padding:"13px",borderRadius:12,border:"none",background:"linear-gradient(135deg,#2E7D32,#65CE5A)",color:"#fff",cursor:busy?"default":"pointer",opacity:busy?0.7:1,fontSize:14,fontWeight:800,display:"flex",alignItems:"center",justifyContent:"center",gap:8}}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12v8a2 2 0 002 2h12a2 2 0 002-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg>
            Compartir
          </button>
        </div>
      </div>
    </div>
  );
}

// Attendance status vocabulary for ONE student in ONE class: a mensual student (per this class's
// resolveStudentComboForClass) only ever cycles Presente/Ausente — mensual has no individual makeup
// concept, so "A Reprogramar" never applies. Combo/individual keep the existing 3-state cycle
// (Presente / Ausente — No Dada / Ausente — Dada) unchanged. Pure; read-only.
const attendanceCycleFor=(students,classRealId,classDate,sid)=>{
  const st=(students||[]).find(s=>s.id===sid);
  const combo=resolveStudentComboForClass(st,classRealId,classDate);
  return combo&&combo.packType==="mensual"?["presente","ausente_dada"]:["presente","ausente_reprog","ausente_dada"];
};
// Class-card attendance SUMMARY badge counts — for Agenda's month/week card renderers (never
// AttModal's per-student chips, which already read attendanceCycleFor/labelFor correctly and are
// unaffected). A mensual student (per THIS class's resolveStudentComboForClass, same per-student
// decision attendanceCycleFor uses — never a global text replacement) contributes NO badge here at
// all — neither their ausente_dada nor any historical ausente_reprog (from before this app version,
// or a legacy combo shape) is counted; the class header simply carries no attendance badge when
// every absence in the log belongs to mensual students. Combo/individual keep their own real
// two-state distinction, counted independently, in the SAME attendanceLog entry — a genuine combo/
// individual "Ausente — Dada"/"A Reprogramar" alert is never hidden just because the class also
// happens to have a mensual student absent that day. attendanceLog itself is never touched — this
// only changes what the header aggregate counts, not what's stored. Pure; read-only; returns zero
// counts (never null) for a missing log so callers can render unconditionally.
const resolveClassAttendanceBadgeCounts=(students,classRealId,classDate,log)=>{
  const isMensual=(sid)=>{
    const st=(students||[]).find(s=>s.id===sid);
    const combo=resolveStudentComboForClass(st,classRealId,classDate);
    return !!(combo&&combo.packType==="mensual");
  };
  let ausenteDada=0,aReprogramar=0;
  (log?.ausente_dada||[]).forEach(sid=>{if(!isMensual(sid))ausenteDada++;});
  (log?.ausente_reprog||[]).forEach(sid=>{if(!isMensual(sid))aReprogramar++;});
  return {ausenteDada,aReprogramar};
};
function AttModal({ att, students, onAttendance, onAbsenceNotice, onClose }) {
  const classRealId=att._seriesId||att.id;
  const [attStatus,setAttStatus]=useState(()=>{
    const init={};
    // Restore previous attendance state if it exists
    const existingLog=(att.attendanceLog||[]).find(e=>e.date===att.date);
    att.students.forEach(sid=>{
      const isMensual=attendanceCycleFor(students,classRealId,att.date,sid).length===2;
      // Stage 2.1: a student with an advance notice (and no attendance of their own yet) starts from that notice,
      // so the coach confirms it or corrects it (e.g. Presente if they came after all).
      const notice=noticeOf(att,att.date,sid);
      const fromNotice=notice?(notice.status==="ausente_reprog"&&isMensual?"ausente_dada":notice.status):null;
      if(existingLog){
        if((existingLog.ausente_dada||[]).includes(sid)) init[sid]="ausente_dada";
        // A mensual student's historical ausente_reprog (from before this change, or from a legacy
        // combo shape) reads back simply as Ausente — no mass migration; re-saving normalizes it below.
        else if((existingLog.ausente_reprog||[]).includes(sid)) init[sid]=isMensual?"ausente_dada":"ausente_reprog";
        else if((existingLog.present||[]).includes(sid)) init[sid]="presente";
        else init[sid]=fromNotice||"presente";
      } else {
        init[sid]=fromNotice||"presente";
      }
    });
    return init;
  });

  // Stage 2.1: definitive attendance is never saved for a future date. There the same screen saves only the absences,
  // as advance notices (class.attendanceNotices, re-validated in saveAbsenceNotices); a student left on Presente is not
  // recorded, and setting back Presente withdraws an existing notice (its history is kept).
  const isFutureDate=att.date>todayIso();
  const handleSave=()=>{
    if(isFutureDate){
      if(!onAbsenceNotice) return;
      const changes=att.students.filter(sid=>students.some(s=>s.id===sid)).map(sid=>{
        const want=attStatus[sid]==="presente"?null:attStatus[sid];
        const cur=noticeOf(att,att.date,sid)?.status||null;
        return want!==cur?{studentId:sid,status:want}:null;
      }).filter(Boolean);
      if(changes.length===0){onClose();return;}
      const r=onAbsenceNotice({seriesId:classRealId,date:att.date,changes});
      if(r&&r.status==="refused"){alert(noticeMessage(r.reason));return;}
      onClose();
      return;
    }
    const presentStudents=att.students.filter(sid=>attStatus[sid]==="presente");
    const ausente_dada=att.students.filter(sid=>attStatus[sid]==="ausente_dada");
    // A mensual student's attStatus is only ever "presente"/"ausente_dada" (attendanceCycleFor never
    // offers "ausente_reprog" to them), so this array can never include one — nothing extra to filter.
    const ausente_reprog=att.students.filter(sid=>attStatus[sid]==="ausente_reprog");
    onAttendance({...att, students:presentStudents, ausente_dada, ausente_reprog});
    onClose();
  };

  const presentCount=Object.values(attStatus).filter(v=>v==="presente").length;
  const ausentCount=Object.values(attStatus).filter(v=>v!=="presente").length;

  const STATUS_LABEL={
    "presente":     {label:"✓ Presente",    bg:"#43A047",color:"#fff"},
    "ausente_reprog":{label:"↩ Ausente — No Dada", bg:"#3949AB",color:"#fff"},
    "ausente_dada": {label:"✗ Ausente — Dada",  bg:"#E65100",color:"#fff"},
  };
  // Mensual shows the same ausente_dada value with the simpler "Ausente" wording (no "— Dada"), matching
  // the 2-state vocabulary — the stored value is unchanged, only the label differs.
  const labelFor=(sid,status)=>{
    const isMensual=attendanceCycleFor(students,classRealId,att.date,sid).length===2;
    if(isMensual&&status==="ausente_dada") return {label:"✗ Ausente",bg:"#E65100",color:"#fff"};
    return STATUS_LABEL[status];
  };
  const cycleStatus=(sid)=>setAttStatus(p=>{
    const cycle=attendanceCycleFor(students,classRealId,att.date,sid);
    const cur=p[sid]||"presente";
    const idx=cycle.indexOf(cur);
    const next=cycle[((idx<0?0:idx)+1)%cycle.length];
    return {...p,[sid]:next};
  });

  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.55)",zIndex:500,display:"flex",alignItems:"flex-end"}}>
      <div style={{background:C.white,borderRadius:"20px 20px 0 0",width:"100%",boxSizing:"border-box",maxHeight:"85%",display:"flex",flexDirection:"column"}}>
        {/* Header */}
        <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",borderRadius:"20px 20px 0 0",padding:"16px 20px"}}>
          <div style={{fontWeight:800,fontSize:16,color:C.white}}>{att.title}</div>
          <div style={{fontSize:12,color:C.muted,marginTop:2}}>{att.date}</div>
          <div style={{display:"flex",gap:12,marginTop:10}}>
            <span style={{fontSize:12,background:"rgba(255,255,255,0.2)",borderRadius:20,padding:"4px 12px",color:C.white,fontWeight:600}}>✓ {presentCount} presentes</span>
            <span style={{fontSize:12,background:"rgba(255,255,255,0.2)",borderRadius:20,padding:"4px 12px",color:C.white,fontWeight:600}}>✗ {ausentCount} ausentes</span>
          </div>
        </div>
        {/* Student list */}
        <div style={{flex:1,overflowY:"auto",padding:"12px 16px"}}>
          {att.students.map(sid=>{
            const st=students.find(s=>s.id===sid);
            if(!st) return null;
            const cur=attStatus[sid]||"presente";
            const curLabel=labelFor(sid,cur);
            return (
              <div key={sid} style={{padding:"10px 0",borderBottom:"1px solid "+C.border}}>
                <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:0}}>
                  {st.photo
                    ?<img src={st.photo} style={{width:36,height:36,borderRadius:"50%",objectFit:"cover",flexShrink:0}}/>
                    :<div style={{width:36,height:36,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:12,fontWeight:700,color:C.white,flexShrink:0}}>{st.avatar}</div>
                  }
                  <div style={{flex:1}}>
                    <div style={{fontWeight:700,fontSize:14,color:C.text}}>{st.name}</div>
                    {(()=>{const n=noticeOf(att,att.date,sid);if(!n)return null;const mensualSt=attendanceCycleFor(students,classRealId,att.date,sid).length===2;return <div style={{fontSize:11,color:C.mutedDark,marginTop:2}}>📣 Avisó: {n.status==="ausente_reprog"?"Ausente — No Dada":mensualSt?"Ausente":"Ausente — Dada"}</div>;})()}
                  </div>
                  <button onClick={()=>cycleStatus(sid)} style={{padding:"8px 16px",borderRadius:20,border:"none",cursor:"pointer",fontSize:12,fontWeight:700,background:curLabel.bg,color:curLabel.color,minWidth:160,textAlign:"center"}}>
                    {curLabel.label}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
        {isFutureDate&&<div role="alert" style={{margin:"0 16px 8px",fontSize:12,color:"#E65100",background:"#FFF3E0",borderRadius:10,padding:"10px 12px"}}>Fecha futura: se guardan solo las ausencias, como avisos. Quien queda en Presente no se registra.</div>}
        {/* Footer */}
        <div style={{padding:"12px 16px",paddingBottom:"calc(28px + env(safe-area-inset-bottom, 34px))",borderTop:"1px solid "+C.border,display:"flex",gap:10}}>
          <button onClick={onClose} style={{flex:1,padding:"12px",borderRadius:12,border:"1.5px solid "+C.border,background:C.white,cursor:"pointer",fontSize:14,color:C.mutedDark,fontWeight:700}}>Cancelar</button>
          <button onClick={handleSave} disabled={isFutureDate&&!onAbsenceNotice} style={{flex:2,padding:"12px",borderRadius:12,border:"none",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",color:C.white,cursor:isFutureDate&&!onAbsenceNotice?"not-allowed":"pointer",opacity:isFutureDate&&!onAbsenceNotice?0.5:1,fontSize:14,fontWeight:800}}>{isFutureDate?"Guardar avisos":"Guardar asistencia"}</button>
        </div>
      </div>
    </div>
  );
}



function Agenda({ students, classes, rawClasses, onSaveClass, onAttendance, onAbsenceNotice, onAddStudent, courts=[], packages=[], onUpdateStudent, onUpdateStudentsBatch, isClassesWriteSettled, onDeleteClass, pendingReprog, onClearPendingReprog, onAddPackage, onRefresh, onReleaseAndRenew, onAddComboDay }) {
  const [selDay,setSelDay]=useState(TODAY_DATE);
  const [viewYear,setViewYear]=useState(new Date().getFullYear());
  const [viewMonth,setViewMonth]=useState(new Date().getMonth());
  const [viewMode,setViewMode]=useState("month");
  const [weekOffset,setWeekOffset]=useState(0);
  const [showNew,setShowNew]=useState(false);
  const [att,setAtt]=useState(null);
  const [editCls,setEditCls]=useState(null);
  const [editScopeData,setEditScopeData]=useState(null);
  const [gridNewTime,setGridNewTime]=useState(null);
  const [highlightCls,setHighlightCls]=useState(null);
  const [confirmDelete,setConfirmDelete]=useState(null); // class to delete
  const mN=["Enero","Febrero","Marzo","Abril","Mayo","Junio","Julio","Agosto","Septiembre","Octubre","Noviembre","Diciembre"];
  const wD=["Domingo","Lunes","Martes","Miércoles","Jueves","Viernes","Sábado"];
  const wDShort=["Dom","Lun","Mar","Mié","Jue","Vie","Sáb"];

  const handleCalNav=(a)=>{
    if(a==="prev"){if(viewMonth===0){setViewMonth(11);setViewYear(y=>y-1);}else setViewMonth(m=>m-1);}
    else if(a==="next"){if(viewMonth===11){setViewMonth(0);setViewYear(y=>y+1);}else setViewMonth(m=>m+1);}
    else setSelDay(a);
  };

  // Week view helpers
  const getWeekDays=(offset)=>{
    const base=new Date(TODAY_DATE+"T12:00:00");
    const dow=base.getDay();
    const monday=new Date(base);
    monday.setDate(base.getDate()-(dow===0?6:dow-1)+(offset*7));
    return Array.from({length:7},(_,i)=>{
      const d=new Date(monday);
      d.setDate(monday.getDate()+i);
      return d;
    });
  };
  const weekDays=getWeekDays(weekOffset);
  const fmt=(d)=>{const mm=String(d.getMonth()+1).padStart(2,"0");const dd=String(d.getDate()).padStart(2,"0");return d.getFullYear()+"-"+mm+"-"+dd;};
  const weekLabel=()=>{
    const s=weekDays[0]; const e=weekDays[6];
    if(s.getMonth()===e.getMonth()) return s.getDate()+" – "+e.getDate()+" de "+mN[s.getMonth()]+" "+s.getFullYear();
    return s.getDate()+" "+mN[s.getMonth()].slice(0,3)+" – "+e.getDate()+" "+mN[e.getMonth()].slice(0,3)+" "+e.getFullYear();
  };

  const dayC=classes.filter(c=>c.date===selDay);
  const sd=new Date(selDay+"T12:00:00");
  const selLabel=wD[sd.getDay()]+" "+sd.getDate()+" de "+mN[sd.getMonth()];

  const [reprog,setReprog]=useState(pendingReprog||null);
  const [showCancel,setShowCancel]=useState(null);
  const [showPause,setShowPause]=useState(null);
  const [showResume,setShowResume]=useState(null);

  // Maps a settled write's CAS status (confirmed/already_applied/conflict/
  // retrying/failed/timeout/cancelled/skipped-*) to runResumeOperation's own
  // structured vocabulary. `key` says WHICH write this outcome belongs to,
  // so a caller can tell "students never confirmed" apart from "students
  // confirmed but classes didn't".
  const classifyWriteOutcome=(outcome,key)=>{
    if(outcome&&(outcome.status==="confirmed"||outcome.status==="already_applied")) return null; // ok — no problem to report
    return {status:outcome?.status||"unknown",key};
  };

  // Shared resume orchestrator — used by BOTH the manual "Reanudar" button
  // (ResumeModal.onResume, below) and the durable-planned-resume detection
  // effect (pause with an upfront resume date), right after this. Single
  // source of truth for: idempotent operation reuse via resumeOperations,
  // ONE batched students write covering every affected student (built from
  // the CURRENT committed state via a producer, never a stale `students`
  // prop — see commitStudentsBatch's own comment), waiting for that write's
  // real confirmation before ever touching classes, waiting for classes'
  // OWN real confirmation too before ever reporting success, and the
  // classes-side compensated/occurrences payload. Neither caller touches
  // onUpdateStudent, setTimeout, or _occOnly directly anymore. ALWAYS
  // returns a structured result — never undefined — so a caller (ResumeModal)
  // can tell a genuine completion from every other outcome and never close
  // claiming success it hasn't verified.
  const runResumeOperation=async({cls:rCls,resumeDate:rDate,pausedCount:pCount,pausedDates:pDates})=>{
    const realId=rCls._seriesId||rCls.id;
    const studentId0=(rCls.students||[])[0];

    // Read-only audit of this class's resumeOperations: a stored operation whose replacement dates
    // collide with dates a contracted slot already occupies is never trusted, and nothing is written
    // for it. Returns the safe rejection, or null when every operation is valid. The students
    // producer only reads the latest committed state and yields nothing, so it never commits.
    const auditResumeOperations=async()=>{
      const dcA=rCls.dateCancellations||{};
      let invalid=false;
      onUpdateStudentsBatch((latest)=>{
        const student0=latest.find(s=>s.id===studentId0);
        if(!student0) return null;
        const combosAll=(student0.combos||[]).filter(c=>c.total>0&&c.packType!=="mensual");
        combosAll.forEach(c=>(c.resumeOperations||[]).forEach(op=>{
          if(op.classId===realId&&!auditResumeOperation(op,combosAll,dcA).valid) invalid=true;
        }));
        return null;
      });
      return invalid?{status:"invalid-operation",reason:"overlapping-dates"}:null;
    };

    if(pCount===0){
      // Section 5: pCount===0 alone never proves "safe to resume" — it only
      // means the caller's OWN combo-date resolution found nothing left to
      // compensate, which can mean several different things. Distinguish
      // them using dateCancellations directly — the reliable per-occurrence
      // source of truth for a recurring class — rather than a class-wide
      // `.paused`/`.cancelType` flag: those only ever reflect ONE specific
      // occurrence's expanded virtual card (accurate when `rCls` IS that
      // card, e.g. the manual ResumeModal flow, but never set on the RAW
      // class row the durable-detection effect passes in, since a
      // recurring class's pause state is inherently per-date, not
      // class-wide).
      const dc=rCls.dateCancellations||{};
      const pausedEntries=Object.entries(dc).filter(([,e])=>e&&e.cancelType==="paused");
      if(pausedEntries.length===0){
        // C: genuinely nothing to do — this class's students have no
        // paused dateCancellations entry at all right now.
        return {status:"noop",reason:"not-paused"};
      }
      const activePaused=pausedEntries.filter(([,e])=>!e.compensated);
      if(activePaused.length===0){
        // A: every paused date is already compensated — a previous resume completed. The
        // second attempt is a true noop: no students write, no classes write, nothing in
        // dateCancellations/resumeOperations/dates/occurrences changes. The only thing that
        // can still need a classes write is a durable plannedResume that was never marked
        // completed; then (and only then) the same _resuming write completes it, without
        // touching any compensated entry (applyResumeToClassRow never rewrites those).
        // An invalid stored operation is reported instead of a silent noop.
        const invalidOp=await auditResumeOperations();
        if(invalidOp) return invalidOp;
        const pendingPlanned=rCls.plannedResume&&!rCls.plannedResume.completed;
        if(!pendingPlanned) return {status:"noop",reason:"already-compensated"};
        const classesResult=await onSaveClass({...rCls,date:rDate,_resuming:true,cancelled:false,cancelType:null,paused:false,applyToAll:false,_compensatedPausedDates:[],_resumeOperationId:null,_newOccurrenceDates:[]},true);
        const classesProblem=classifyWriteOutcome(classesResult,"classes");
        return classesProblem||{status:"completed"};
      }
      // Section 4 (partición por resumeDate): pDates already excludes any
      // active-paused date >= rDate (only dates strictly before rDate ever
      // need a replacement — see resolvePausedDatesForResume/ResumeModal,
      // neither of which falls back to "use all" anymore). pCount===0 here
      // with active-paused entries still outstanding means one of two
      // things, and mixing them up would either resume too early (B) or
      // stall forever on a legitimate case (E):
      if(activePaused.some(([d])=>d<rDate)){
        // B: at least one active-paused date IS before rDate, so the
        // caller's OWN resolution should have surfaced it as pausedDates —
        // it didn't, meaning this call's view is stale relative to that
        // computation (a genuine race). Never blindly resume against
        // evidence we can't reconcile — wait for a fresher snapshot (the
        // durable-detection effect naturally retries on the next classes
        // change; a manual click gets fresh state on its next render).
        return {status:"pending",reason:"pause-not-yet-visible"};
      }
      // E: every active-paused date is >= rDate — the coach picked a resume
      // date early enough that NONE of the still-paused sessions need a
      // replacement; they simply "vuelven a Programada". The _resuming
      // interceptor's own `d>=editDate` cleanup already un-pauses them
      // (deletes their dateCancellations entry) unconditionally — nothing
      // needs to be passed as _compensatedPausedDates for this branch, and
      // _newOccurrenceDates stays empty: zero replacements, by design, not
      // by an "use all paused dates" fallback.
      const classesResultE=await onSaveClass({...rCls,date:rDate,_resuming:true,cancelled:false,cancelType:null,paused:false,applyToAll:false,_compensatedPausedDates:[],_resumeOperationId:null,_newOccurrenceDates:[]},true);
      const classesProblemE=classifyWriteOutcome(classesResultE,"classes");
      return classesProblemE||{status:"completed"};
    }

    const dowSet_R=resumeDowSet(rCls.days);
    const dcR=rCls.dateCancellations||{};
    let genFailed=false;
    let invalidOp=false;

    // Section 2: build the operation AND the updated students entirely
    // inside this producer, against `latest` — the state commitStudentsBatch
    // itself reads synchronously from latestStudentsRef at call time — never
    // from the `students` prop closure, which could be stale relative to a
    // payment/attendance/reconcile that landed after this render.
    const {promise,operation}=onUpdateStudentsBatch((latest)=>{
      const student0=latest.find(s=>s.id===studentId0);
      const combo0=(student0?.combos||[]).filter(c=>c.total>0&&c.packType!=="mensual");
      const lastCombo0=combo0[combo0.length-1];

      // Idempotencia durable (Alternativa C): antes de generar fechas
      // nuevas, buscar si el combo YA tiene una operación de reanudación
      // registrada para esta clase y exactamente este conjunto de
      // pausedDates — sobrevive a F5, a un conflict/Descartar en "classes"
      // que dejó "students" ya confirmado, y a dos pestañas (la que pierde
      // el CAS reconcilia y encuentra la operación que la otra ya escribió).
      // pDates ya viene ordenado/deduplicado por el llamador.
      const existingOp=(lastCombo0?.resumeOperations||[]).find(op=>op.classId===realId&&JSON.stringify(op.pausedDates)===JSON.stringify(pDates));

      let operation;
      if(existingOp){
        operation=existingOp; // reutilizar id y replacementDates — nunca generar un segundo lote
        // Section 5: `existingOp` matches on classId+pausedDates only, never
        // on resumeDate — a retry (after a conflict, F5, or a second tab)
        // for the SAME paused dates may legitimately carry a DIFFERENT
        // resumeDate than the one the original operation was computed for.
        // Silently honoring the NEW date here would desync it from the
        // ALREADY-generated replacementDates (computed relative to the
        // ORIGINAL date) — and silently keeping the OLD date would ignore
        // what the user just chose without telling anyone. Neither happens:
        // the original date is reused deterministically (never a second,
        // possibly-overlapping batch of replacement dates), and the
        // mismatch is reported back on the result so the caller can inform
        // the user explicitly instead of staying silent about it.
      } else {
        const newDates=computeResumeReplacementDates({combos:combo0,dates:lastCombo0?.dates||[],dc:dcR,dowSet:dowSet_R,resumeDate:rDate,pCount});
        if(!newDates){ genFailed=true; return null; }
        operation={id:crypto.randomUUID(),classId:realId,pausedDates:pDates,replacementDates:newDates,resumeDate:rDate,createdAt:Date.now()};
      }

      // Defense: the operation about to be committed (new, or reused from a previous attempt) must not
      // put a replacement on a date another slot occupies. Nothing is written when it does.
      if(lastCombo0){
        const projected=combo0.map(c=>c===lastCombo0?applyOperationToCombo(c,operation):c);
        if(!auditResumeOperation(operation,projected,dcR).valid){ invalidOp=true; return null; }
      }

      let updatedCount=0;
      const next=latest.map(s=>{
        if(!(rCls.students||[]).includes(s.id)) return s;
        const combos2=[...(s.combos||[])];
        let lastIdx=-1;
        for(let ci=combos2.length-1;ci>=0;ci--){
          if(combos2[ci].dates&&combos2[ci].packType!=="mensual"){lastIdx=ci;break;}
        }
        if(lastIdx===-1) return s;
        const combo=combos2[lastIdx];
        combos2[lastIdx]=applyOperationToCombo(combo,operation);
        updatedCount++;
        return {...s,combos:combos2};
      });
      if(updatedCount===0) return null; // no affected student found in `latest` — nothing to commit
      return {next,operation};
    });

    if(!operation){
      // D: the producer found none of rCls.students in the current
      // committed state — a genuine data inconsistency (e.g. the class
      // references students that no longer exist). Never write classes.
      if(invalidOp) return {status:"invalid-operation",reason:"overlapping-dates"};
      return {status:"error",reason:genFailed?"no-free-dates":"no-affected-students"};
    }

    // Section 5: `operation.resumeDate` is the single authoritative date
    // from here on — whatever this specific call's caller passed as `rDate`
    // is only ever used to (a) look up/generate `operation` above and (b)
    // detect a mismatch to report. The class row itself is always edited at
    // `operation.resumeDate`, so a reused operation's ALREADY-generated
    // replacementDates (computed relative to that original date) never
    // desync from the editDate the interceptor un-pauses from.
    const resumeDateOverridden=operation.resumeDate!==rDate;

    // Orden durable: nunca marcar "classes" como compensated sin haber
    // confirmado "students" primero — una sola escritura, una sola promesa
    // real. Ante conflict/failed/timeout/cancelled/retrying, no se toca
    // "classes" — la UI sigue mostrando la pausa como pendiente y un
    // reintento posterior descubre la operación ya escrita en vez de
    // generar reemplazos nuevos.
    const studentsResult=await promise;
    const studentsProblem=classifyWriteOutcome(studentsResult,"students");
    if(studentsProblem) return {...studentsProblem,resumeOperationId:operation.id,resumeDateOverridden,effectiveResumeDate:operation.resumeDate};

    // Recién ahora, con "students" realmente confirmado: compensated +
    // compensatedBy + des-pausa + las nuevas occurrences, todo en la misma
    // escritura durable de "classes" — y su propia promesa real se espera
    // también, en vez de asumir éxito apenas se la despacha.
    const classesResult=await onSaveClass({...rCls,date:operation.resumeDate,_resuming:true,cancelled:false,cancelType:null,paused:false,applyToAll:false,_compensatedPausedDates:operation.pausedDates,_resumeOperationId:operation.id,_newOccurrenceDates:operation.replacementDates},true);
    const classesProblem=classifyWriteOutcome(classesResult,"classes");
    if(classesProblem) return {...classesProblem,resumeOperationId:operation.id,resumeDateOverridden,effectiveResumeDate:operation.resumeDate};

    return {status:"completed",resumeOperationId:operation.id,resumeDateOverridden,effectiveResumeDate:operation.resumeDate};
  };

  // Section 4: "pausar con fecha" no longer relies on transient pendingResume
  // React state (lost on any F5/remount before this effect got a chance to
  // run — see PauseModal's onPause below, which now writes the resume intent
  // DURABLY onto the class row itself as `plannedResume`, in the SAME CAS
  // write as the pause). This effect is the recovery/completion path: it
  // runs on mount and whenever classes changes (a fresh reconcile from
  // another tab/device can bring in a NEW incomplete plannedResume too),
  // scans for any class with an incomplete plannedResume, and delegates to
  // the SAME runResumeOperation orchestrator the manual button uses.
  // plannedResumeInFlightRef prevents starting a second concurrent attempt
  // for the same plannedResume.id while one is already awaiting; it does NOT
  // prevent retrying on a LATER classes change if that attempt returned
  // anything other than "completed" — the next state change (or the
  // student manually clicking "Reanudar") gets another chance, and
  // resumeOperations' own idempotency guarantees no duplicate replacements
  // regardless of how many attempts it takes.
  const plannedResumeInFlightRef=useRef(new Set());
  useEffect(()=>{
    // Verification finding: this used to act on `plannedResume` the instant
    // it showed up in local `classes` state — which happens as soon as the
    // pause write's OPTIMISTIC update commits, well before its CAS write to
    // "classes" is actually confirmed/already_applied server-side. Starting
    // to modify `students` (new replacement dates, resumeOperations) on top
    // of a pause that might still conflict/retry/fail/timeout/get cancelled
    // could commit a resume for a pause that classes never durably recorded.
    // isClassesWriteSettled asks the REAL outbox — never proceeds while this
    // identity's "classes" key has any conflict/quarantine/volatile-unsafe/
    // pendingOwn write outstanding. Nothing forces a re-render when a
    // pending write later confirms (that's plain module/localStorage
    // bookkeeping, no setState), so an attempt skipped here is retried on
    // the next natural classes/students/rawClasses change (a manual action,
    // a periodic reconcile, a tab-visibility resync) — never on a timer.
    if(isClassesWriteSettled&&!isClassesWriteSettled()) return;
    const source=rawClasses||classes;
    source.forEach(c=>{
      const pr=c.plannedResume;
      if(!pr||pr.completed) return;
      if(plannedResumeInFlightRef.current.has(pr.id)) return;
      plannedResumeInFlightRef.current.add(pr.id);
      const pDatesPR=resolvePausedDatesForResume(c,students,pr.resumeDate);
      runResumeOperation({cls:c,resumeDate:pr.resumeDate,pausedCount:pDatesPR.length,pausedDates:pDatesPR}).finally(()=>{
        plannedResumeInFlightRef.current.delete(pr.id);
      });
    });
  },[classes,rawClasses,students]);
  // Auto-open reprog modal if navigated from dashboard
  useEffect(()=>{if(pendingReprog){setShowCancel(pendingReprog);onClearPendingReprog&&onClearPendingReprog();}},[pendingReprog]); // class to reschedule

  // "Volver a fecha original": only an ORIGINAL card that today reads as history-reprog (read-only) and whose relation is
  // a direct X -> Z (revertible now or blocked with a reason) gets "Opciones"; every other shape stays read-only as before.
  const revertInfoOf=(c,agMenu)=>{
    if(!agMenu.readOnly||agMenu.kind!=="history-reprog") return null;
    const r=resolveRevertReprogTarget({series:(rawClasses||classes).find(c2=>c2.id===(c._seriesId||c.id)),students,originDate:c.date,todayDate:todayIso()});
    return r.kind==="readonly"?null:r;
  };
  const renderRevertModal=(c)=>{
    if(!revertInfoOf(c,resolveAgendaMenu(c,resolveAgendaCardStatus(c,students,classes,TODAY_DATE),WEEK_AGO))) return null;
    return <RevertReprogModal key={c._virtualId||c.id} cls={c} series={(rawClasses||classes).find(c2=>c2.id===(c._seriesId||c.id))} students={students} isSettled={isClassesWriteSettled} onSave={onSaveClass} onClose={()=>setHighlightCls(null)}/>;
  };
  // A reprogrammed ORIGINAL date whose class was already given elsewhere (BUG-COMBO-01 follow-up, Pato 26/10 -> 02/10):
  // shown grey "Sin pagar" and offered "Renovar Combo desde esta fecha" — the same candidate Cobros reads. Nothing is
  // written until the coach confirms; the App orchestrator re-validates everything against the latest state.
  const [releaseBusy,setReleaseBusy]=useState(false);
  const [addDayFor,setAddDayFor]=useState(null); // series id of the open "Agregar día al combo"
  // Grey "Sin pagar" cards, the Asistencia lock and Renovar Combo read only the combos of each card's own class.
  const greyScopeClasses=rawClasses||classes;
  const greyScope={classes:greyScopeClasses,knownSeriesIds:new Set((greyScopeClasses||[]).map(seriesIdOf))};
  const releaseCandidateOf=(c)=>{
    if(!onReleaseAndRenew||!c||!c.cancelled||c.cancelType!=="cancelled_reprog"||!c.rescheduledTo) return null;
    const cand=resolveReleaseCandidate({classes:rawClasses||classes,students,seriesId:c._seriesId||c.id,date:c.date,todayDate:todayIso()});
    return cand.ok?cand:null;
  };
  const renderReleaseModal=(c,cand)=>(
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.45)",zIndex:99,display:"flex",alignItems:"center",justifyContent:"center",padding:"0 16px"}} onClick={()=>setHighlightCls(null)}>
      <div style={{background:C.white,borderRadius:24,padding:"20px 20px 24px",width:"100%",boxShadow:"0 20px 60px rgba(0,0,0,0.25)"}} onClick={e=>e.stopPropagation()}>
        <div style={{fontWeight:900,fontSize:20,color:C.text}}>{c.title}</div>
        <div style={{fontSize:13,color:C.mutedDark,marginTop:2,marginBottom:12}}>{fmtDate(c.date)} · {c.time+(c.timeEnd?" – "+c.timeEnd:"")}</div>
        <div style={{fontSize:13,color:C.text,background:C.bg,borderRadius:12,padding:"10px 12px",marginBottom:14}}>La clase original de este día ya se dio el {fmtDate(cand.destination)}. Esta fecha queda libre para el combo nuevo. El historial, la asistencia y los pagos del combo anterior no cambian.</div>
        <button disabled={releaseBusy} onClick={async()=>{
          if(releaseBusy) return;
          setReleaseBusy(true);
          try{
            const r=await onReleaseAndRenew({seriesId:cand.seriesId,date:cand.date});
            if(r&&r.status==="completed") setHighlightCls(null);
            else alert(releaseMessage(r&&r.reason,r));
          } finally { setReleaseBusy(false); }
        }} style={{width:"100%",padding:"13px",borderRadius:14,border:"none",background:releaseBusy?"#ccc":"linear-gradient(135deg,#1565C0,#1976D2)",color:"#fff",fontSize:14,cursor:releaseBusy?"default":"pointer",fontWeight:800,marginBottom:10}}>
          {releaseBusy?"Guardando…":"🔄 Renovar Combo desde esta fecha"}
        </button>
        <button onClick={()=>setHighlightCls(null)} style={{width:"100%",padding:"12px",borderRadius:14,border:"1.5px solid "+C.border,background:C.white,color:C.mutedDark,fontSize:14,cursor:"pointer",fontWeight:700}}>Cerrar</button>
      </div>
    </div>
  );


  const ClassCard=({c})=>{
    const log=(c.attendanceLog||[]).find(e=>e.date===c.date);
    const {ausenteDada:dadaCount,aReprogramar:reprogCount}=resolveClassAttendanceBadgeCounts(students,c._seriesId||c.id,c.date,log);
    // Determine cancel/reprog/paused state
    const isCancelled=c.cancelled&&c.cancelType==="cancelled";
    const isReprogWithDate=c.cancelled&&c.cancelType==="cancelled_reprog"&&c.rescheduledTo;
    const isReprogNoDate=c.cancelled&&c.cancelType==="cancelled_reprog"&&!c.rescheduledTo;
    const isPaused=c.paused||c.cancelType==="paused";
    // Card background based on state
    const cardBg=isPaused?"#FFF3E0":isCancelled?"#FFF0F0":isReprogWithDate?"#E8F5E9":isReprogNoDate?"#E3F2FD":C.white;
    const cardBorder=isPaused?"1.5px solid #FFB74D":isCancelled?"1.5px solid #FFCDD2":isReprogWithDate?"1.5px solid #A5D6A7":isReprogNoDate?"1.5px solid #90CAF9":"1px solid rgba(44,94,247,0.06)";
    // Status label
    const statusLabel=isPaused?"(Pausada)":isCancelled?"(Cancelada)":isReprogWithDate?"(Reprogramada)":isReprogNoDate?"(A Reprogramar)":c.rescheduled?"(Reprogramada)":"";
    const statusColor=isPaused?"#E65100":isCancelled?"#C62828":isReprogWithDate?"#2E7D32":isReprogNoDate?"#1565C0":"#2E7D32";
    return (
    <WhiteCard style={{marginBottom:12,background:cardBg,border:cardBorder}}>
      <div style={{display:"flex",justifyContent:"space-between",marginBottom:8}}>
        <div><div style={{fontWeight:800,fontSize:15,color:C.text}}>{c.title}{statusLabel&&<span style={{fontSize:12,fontWeight:700,color:statusColor,marginLeft:6}}>{statusLabel}</span>}</div><div style={{fontSize:12,color:C.mutedDark}}>{c.time+" · "+c.court}</div>
          {isReprogWithDate&&<div style={{fontSize:11,color:"#2E7D32",marginTop:2}}>📅 Reprogramada al {fmtDate(c.rescheduledTo)}</div>}
        </div>
        <span style={{background:C.blueL,color:C.blue2,fontSize:11,padding:"4px 10px",borderRadius:20,fontWeight:600,height:"fit-content"}}>{c.days.join(" · ")}</span>
      </div>
      <div style={{display:"flex",flexWrap:"wrap",gap:6,marginBottom:(dadaCount||reprogCount)?6:12}}>
        {c.students.map(sid=>{const st=students.find(s=>s.id===sid);return st?(<div key={sid} style={{display:"flex",alignItems:"center",gap:6,background:C.blueL,borderRadius:20,padding:"4px 10px 4px 6px",fontSize:12,color:C.blue2,fontWeight:600}}><div style={{width:20,height:20,borderRadius:"50%",background:C.blue2,display:"flex",alignItems:"center",justifyContent:"center",fontSize:9,color:C.white,fontWeight:700}}>{st.avatar[0]}</div>{st.name.split(" ")[0]}</div>):null;})}
      </div>
      {(dadaCount>0||reprogCount>0)&&(
        <div style={{display:"flex",gap:6,marginBottom:12,flexWrap:"wrap"}}>
          {dadaCount>0&&<span style={{fontSize:11,padding:"3px 10px",borderRadius:20,background:"#FFF3E0",color:"#E65100",fontWeight:700}}>✗ {dadaCount} Ausente-Dada</span>}
          {reprogCount>0&&<span style={{fontSize:11,padding:"3px 10px",borderRadius:20,background:"#FFF8E1",color:"#F57F17",fontWeight:700}}>↩ {reprogCount} A Reprogramar</span>}
        </div>
      )}
      <div style={{display:"flex",gap:8,marginBottom:8}}>
        <button onClick={()=>setEditCls(c)} style={{flex:1,padding:"9px",borderRadius:10,border:"none",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",color:C.white,fontSize:12,cursor:"pointer",fontWeight:700}}>Modificar</button>
        <button onClick={()=>setAtt({...c,attendanceLog:c.attendanceLog||[]})} style={{flex:1,padding:"9px",borderRadius:10,border:"none",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",color:C.white,fontSize:12,cursor:"pointer",fontWeight:700}}>Asistencia</button>
        <button onClick={()=>{setConfirmDelete(c);}} style={{width:38,padding:"9px",borderRadius:10,border:"none",background:"#FFEBEE",color:"#C62828",fontSize:14,cursor:"pointer",flexShrink:0}}>🗑</button>
      </div>
      {c.date>=WEEK_AGO&&<div style={{display:"flex",gap:8,marginBottom:8}}>
        <button onClick={()=>{
          if(isPaused){setShowResume(c);}
          else{setShowPause(c);}
        }} style={{flex:1,padding:"10px",borderRadius:10,border:"none",background:isPaused?"linear-gradient(135deg,#2E7D32,#43A047)":"linear-gradient(135deg,#E65100,#FF8F00)",color:C.white,fontSize:12,cursor:"pointer",fontWeight:700}}>{isPaused?"▶ Reanudar clase":"⏸ Pausar clase"}</button>
      </div>}
      {c.date>=WEEK_AGO&&(()=>{
        const isReprogNoDate=c.cancelled&&c.cancelType==="cancelled_reprog"&&!c.rescheduledTo;
        const isCancelledPure=c.cancelled&&c.cancelType==="cancelled";
        const isReprogDone=c.cancelled&&c.cancelType==="cancelled_reprog"&&c.rescheduledTo;
        if(isReprogNoDate) return <button onClick={()=>setShowCancel(c)} style={{width:"100%",padding:"10px",borderRadius:10,border:"none",background:"linear-gradient(135deg,#1565C0,#42A5F5)",color:C.white,fontSize:12,cursor:"pointer",fontWeight:700}}>📅 Asignar fecha de reprogramación</button>;
        if(isCancelledPure) return <button onClick={()=>onSaveClass({...c,cancelled:false,cancelType:null,rescheduledTo:null,applyToAll:false,_reactivating:true},true)} style={{width:"100%",padding:"10px",borderRadius:10,border:"none",background:"linear-gradient(135deg,#1565C0,#42A5F5)",color:C.white,fontSize:12,cursor:"pointer",fontWeight:700}}>↩ Reactivar clase</button>;
        if(isReprogDone) return <button onClick={()=>onSaveClass({...c,cancelled:false,cancelType:null,rescheduledTo:null,applyToAll:false,_reactivating:true},true)} style={{width:"100%",padding:"10px",borderRadius:10,border:"none",background:"linear-gradient(135deg,#1565C0,#42A5F5)",color:C.white,fontSize:12,cursor:"pointer",fontWeight:700}}>↩ Volver a fecha original</button>;
        return <button onClick={()=>setShowCancel(c)} style={{width:"100%",padding:"10px",borderRadius:10,border:"none",background:"linear-gradient(135deg,#E65100,#FF8F00)",color:C.white,fontSize:12,cursor:"pointer",fontWeight:700}}>📅 Reprogramar / Cancelar</button>;
      })()}
    </WhiteCard>
    );
  };

  return (
    <div style={{flex:1,display:"flex",flexDirection:"column",background:C.bg,position:"relative",overflow:"hidden"}}>
      <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"16px 16px 16px",flexShrink:0}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:12}}>
          <div style={{fontSize:18,fontWeight:800,color:C.white}}>Agenda</div>
          <button onClick={()=>setShowNew(true)} style={{padding:"10px 16px",borderRadius:20,border:"none",background:"linear-gradient(135deg,#52C048,#65CE5A)",color:C.white,fontSize:13,cursor:"pointer",fontWeight:700}}>+ Crear Clase</button>
        </div>
        <div style={{display:"flex",gap:8}}>
          {[["month","Mensual"],["week","Semanal"]].map(([k,l])=>(
            <button key={k} onClick={()=>setViewMode(k)} style={{padding:"6px 18px",borderRadius:20,border:"none",cursor:"pointer",fontSize:12,fontWeight:700,background:viewMode===k?C.white:C.whiteA,color:viewMode===k?C.blue2:C.white}}>{l}</button>
          ))}
        </div>
      </div>

      {viewMode==="month"&&(
        <div style={{flex:1,overflowY:"auto",background:C.bg}}>
          {/* Calendar */}
          <div style={{background:C.white,margin:"12px 12px 0",borderRadius:20,padding:"16px",boxShadow:"0 2px 12px rgba(44,94,247,0.08)"}}>
            {/* Month nav */}
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:16}}>
              <button onClick={()=>handleCalNav("prev")} style={{background:C.bg,border:"1px solid "+C.border,borderRadius:10,width:36,height:36,cursor:"pointer",color:C.blue2,fontWeight:800,fontSize:16,display:"flex",alignItems:"center",justifyContent:"center"}}>{"<"}</button>
              <div style={{fontSize:16,fontWeight:800,color:C.text}}>{mN[viewMonth]+" "+viewYear}</div>
              <button onClick={()=>handleCalNav("next")} style={{background:C.bg,border:"1px solid "+C.border,borderRadius:10,width:36,height:36,cursor:"pointer",color:C.blue2,fontWeight:800,fontSize:16,display:"flex",alignItems:"center",justifyContent:"center"}}>{">"}</button>
            </div>
            {/* Day headers */}
            <div style={{display:"grid",gridTemplateColumns:"repeat(7,1fr)",marginBottom:8}}>
              {["Lu","Ma","Mi","Ju","Vi","Sá","Do"].map(d=>(
                <div key={d} style={{textAlign:"center",fontSize:11,fontWeight:700,color:C.mutedDark,padding:"4px 0"}}>{d}</div>
              ))}
            </div>
            {/* Calendar cells */}
            {(()=>{
              const firstDay=new Date(viewYear,viewMonth,1).getDay();
              const daysInMonth=new Date(viewYear,viewMonth+1,0).getDate();
              const startOffset=firstDay===0?6:firstDay-1;
              const cells=[];
              for(let i=0;i<startOffset;i++) cells.push(null);
              for(let d=1;d<=daysInMonth;d++) cells.push(d);
              while(cells.length%7!==0) cells.push(null);
              return (
                <div style={{display:"grid",gridTemplateColumns:"repeat(7,1fr)",gap:2}}>
                  {cells.map((d,i)=>{
                    if(!d) return <div key={"e"+i}/>;
                    const mm=String(viewMonth+1).padStart(2,"0");
                    const dd=String(d).padStart(2,"0");
                    const ds=viewYear+"-"+mm+"-"+dd;
                    const isA=selDay===ds; const isToday=ds===TODAY_DATE;
                    const allDayCls=classes.filter(c=>c.date===ds);
                    const normalCls=allDayCls.filter(c=>!c.cancelled);
                    const cancelledCls=allDayCls.filter(c=>c.cancelled&&c.cancelType==="cancelled");
                    const reprogCls=allDayCls.filter(c=>c.cancelled&&c.cancelType==="cancelled_reprog");
                    const count=normalCls.length;
                    const totalCount=allDayCls.length;
                    return (
                      <button key={i} onClick={()=>handleCalNav(ds)} style={{background:isA?"linear-gradient(135deg,"+C.blue2+","+C.blue3+")":isToday?C.blueL:"transparent",border:isToday&&!isA?"2px solid "+C.blue2:"2px solid transparent",borderRadius:12,padding:"6px 2px",cursor:"pointer",display:"flex",flexDirection:"column",alignItems:"center",gap:2,minHeight:48}}>
                        <span style={{fontSize:14,fontWeight:isA||isToday||totalCount>0?800:400,color:isA?C.white:isToday?C.blue2:C.text,lineHeight:1}}>{d}</span>
                        {totalCount>0&&(
                          <div style={{display:"flex",gap:2,justifyContent:"center",flexWrap:"wrap"}}>
                            {totalCount<=3?allDayCls.map((c,ci)=>{
                              const dotColor=isA?"rgba(255,255,255,0.8)":c.cancelled&&c.cancelType==="cancelled"?"#E53935":c.cancelled&&c.cancelType==="cancelled_reprog"?"#2E7D32":C.blue2;
                              return <div key={ci} style={{width:5,height:5,borderRadius:"50%",background:dotColor}}/>;
                            }):(
                              <span style={{fontSize:9,fontWeight:700,color:isA?C.white:C.blue2}}>{totalCount}</span>
                            )}
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            })()}
          </div>

          {/* Selected day classes - compact */}
          <div style={{padding:"12px 12px 80px"}}>
            <div style={{fontSize:14,fontWeight:800,color:C.blue2,marginBottom:10}}>{selLabel+" | "+dayC.length+" clase"+(dayC.length!==1?"s":"")}</div>
            {dayC.length===0?(
              <div style={{textAlign:"center",padding:"24px 0",color:C.mutedDark}}>
                <div style={{fontSize:28,marginBottom:8}}>📅</div>
                <div style={{fontSize:14,fontWeight:600}}>Sin clases este día</div>
                <div style={{fontSize:12,marginTop:4}}>Tocá + para agregar</div>
              </div>
            ):dayC.map(c=>{
              // A releasable original date reads as a neutral grey card (cv), never as "Reprogramada".
              const relCand=releaseCandidateOf(c);
              const cv=relCand?{...c,cancelled:false,cancelType:null,rescheduledTo:null,paused:false}:c;
              const isGreyCard=!!relCand||isNextComboPending(c,students,greyScope);
              const isCancelled=cv.cancelled&&cv.cancelType==="cancelled";
              const agSt=resolveAgendaCardStatus(c,students,classes,TODAY_DATE);
              const agMenu=resolveAgendaMenu(c,agSt,WEEK_AGO);
              const rvInfo=revertInfoOf(c,agMenu);
              const canOpenMenu=!agMenu.readOnly||!!rvInfo||!!relCand;
              const reprogTo=c.rescheduledTo||agSt.reprogSettledTo;
              const isReprogWithDate=cv.cancelled&&cv.cancelType==="cancelled_reprog"&&reprogTo;
              const isReprogNoDate=cv.cancelled&&cv.cancelType==="cancelled_reprog"&&!reprogTo;
              const isPaused=cv.paused||cv.cancelType==="paused";
              const cardBg=isPaused?"#FFF3E0":isCancelled?"#FFF0F0":isReprogWithDate?"#E8F5E9":isReprogNoDate?"#E3F2FD":isGreyCard?"#F5F5F5":C.white;
              return (
              <div key={c._virtualId||c.id} onClick={canOpenMenu?()=>setHighlightCls((c._virtualId||c.id)===highlightCls?null:(c._virtualId||c.id)):undefined} style={{background:cardBg,borderRadius:16,padding:"12px 14px",marginBottom:10,boxShadow:highlightCls===(c._virtualId||c.id)?"0 4px 16px rgba(44,94,247,0.18)":"0 2px 10px rgba(44,94,247,0.07)",border:"1.5px solid "+(highlightCls===(c._virtualId||c.id)?C.blue2:isPaused?"#FFB74D":isCancelled?"#FFCDD2":isReprogWithDate?"#A5D6A7":isReprogNoDate?"#90CAF9":isGreyCard?"#BDBDBD":C.border),cursor:canOpenMenu?"pointer":"default",opacity:isGreyCard?0.75:1,transition:"box-shadow 0.15s,border 0.15s"}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:8}}>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{display:"flex",alignItems:"center",gap:6,flexWrap:"wrap",marginBottom:4}}>
                      <div style={{fontWeight:800,fontSize:15,color:isPaused?"#E65100":isCancelled?"#C62828":isReprogNoDate?"#1565C0":isReprogWithDate?"#2E7D32":isGreyCard?"#9E9E9E":C.text}}>{c.title}{isPaused?" (Pausada)":isCancelled?" (Cancelada)":isReprogWithDate?" (Reprogramada)":isReprogNoDate?" (A Reprogramar)":""}</div>
                      {agendaPaymentChip(agSt.payment,10)}
                      {isGreyCard&&<span style={{fontSize:10,padding:"2px 7px",borderRadius:10,background:"#EEEEEE",color:"#757575",fontWeight:700}}>Sin pagar</span>}
                      {(()=>{const log=(c.attendanceLog||[]).find(e=>e.date===c.date);if(!log)return null;const {ausenteDada,aReprogramar}=resolveClassAttendanceBadgeCounts(students,c._seriesId||c.id,c.date,log);if(!ausenteDada&&!aReprogramar)return null;return(<>{ausenteDada>0&&<span style={{fontSize:10,padding:"2px 7px",borderRadius:10,background:"#FFF3E0",color:"#E65100",fontWeight:700}}>✗ Ausente-Dada</span>}{aReprogramar>0&&<span style={{fontSize:10,padding:"2px 7px",borderRadius:10,background:"#FFF8E1",color:"#F57F17",fontWeight:700}}>↩ A Reprogramar</span>}</>);})()}
                    </div>
                    {isReprogWithDate&&reprogTo&&<div style={{fontSize:11,color:"#2E7D32",marginBottom:4}}>📅 Reprogramada al {fmtDate(reprogTo)}</div>}
                    {relCand&&<div style={{fontSize:11,color:"#757575",marginBottom:4}}>Clase dada el {fmtDate(relCand.destination)} · podés renovar desde esta fecha</div>}
                    <div style={{display:"flex",alignItems:"center",gap:6,flexWrap:"wrap"}}>
                      {(c.days||[]).map(d=><span key={d} style={{fontSize:11,padding:"2px 7px",borderRadius:20,background:C.blueL,color:C.blue2,fontWeight:600}}>{d}</span>)}
                      <span style={{fontSize:12,color:C.mutedDark}}>{c.time+(c.timeEnd?" - "+c.timeEnd:"")} · {c.court}</span>
                    </div>
                  </div>
                  {canOpenMenu&&<div style={{flexShrink:0}}>
                    <div style={{display:"flex",alignItems:"center",gap:4,background:highlightCls===(c._virtualId||c.id)?C.blue2:"#F0F2FF",borderRadius:20,padding:"5px 10px"}}>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill={highlightCls===(c._virtualId||c.id)?"#fff":C.blue2}><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>
                      <span style={{fontSize:10,fontWeight:700,color:highlightCls===(c._virtualId||c.id)?"#fff":C.blue2}}>{highlightCls===(c._virtualId||c.id)?"Cerrar":"Opciones"}</span>
                    </div>
                  </div>}
                </div>
                <div style={{display:"flex",gap:4,marginTop:8,flexWrap:"wrap"}}>
                  {(c.students||[]).map(sid=>{const st=students.find(s=>s.id===sid);if(!st)return null;const attSt=getAttendanceChipStatus(c,sid);const attStyle=attSt&&ATT_CHIP_STYLE[attSt];return (
                    <div key={sid} style={{display:"flex",alignItems:"center",gap:4,background:attStyle?attStyle.bg:C.blueL,borderRadius:20,padding:"3px 8px 3px 4px"}}>
                      <div style={{width:18,height:18,borderRadius:"50%",background:attStyle?attStyle.color:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:8,fontWeight:800,color:C.white}}>{st.avatar[0]}</div>
                      <span style={{fontSize:11,color:attStyle?attStyle.color:C.blue2,fontWeight:600}}>{st.name.split(" ")[0]}{attStyle?" "+attStyle.icon:""}</span>
                    </div>
                  );})}
                </div>
              </div>
            );})}
          </div>

          {/* Class action modal */}
          {highlightCls&&(()=>{
            const c=classes.find(x=>(x._virtualId||x.id)===highlightCls);
            if(!c) return null;
            {const rc=releaseCandidateOf(c);if(rc) return renderReleaseModal(c,rc);}
            if(resolveAgendaMenu(c,resolveAgendaCardStatus(c,students,classes,TODAY_DATE),WEEK_AGO).readOnly) return renderRevertModal(c);
            return (
              <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.45)",zIndex:99,display:"flex",alignItems:"center",justifyContent:"center",padding:"0 16px"}} onClick={()=>setHighlightCls(null)}>
                <div style={{background:C.white,borderRadius:24,padding:"20px 20px 24px",width:"100%",boxShadow:"0 20px 60px rgba(0,0,0,0.25)"}} onClick={e=>e.stopPropagation()}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:12}}>
                    <div>
                      <div style={{fontWeight:900,fontSize:20,color:C.text}}>{c.title}</div>
                      <div style={{fontSize:13,color:C.mutedDark,marginTop:2}}>{c.time+(c.timeEnd?" – "+c.timeEnd:"")} · {c.court}</div>
                    </div>
                    <div style={{display:"flex",gap:8}}>
                      <button onClick={()=>{setConfirmDelete(c);setHighlightCls(null);}} style={{width:36,height:36,borderRadius:"50%",background:"#FFEBEE",border:"none",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#C62828" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
                      </button>
                      <button onClick={()=>setHighlightCls(null)} style={{width:36,height:36,borderRadius:"50%",background:C.bg,border:"none",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={C.mutedDark} strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                      </button>
                    </div>
                  </div>
                  <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:18}}>
                    {(c.students||[]).map(sid=>{const st=students.find(s=>s.id===sid);if(!st)return null;const attSt=getAttendanceChipStatus(c,sid);const attStyle=attSt&&ATT_CHIP_STYLE[attSt];return (
                      <div key={sid} style={{display:"flex",alignItems:"center",gap:5,background:attStyle?attStyle.bg:C.blueL,borderRadius:20,padding:"4px 10px 4px 4px"}}>
                        <div style={{width:22,height:22,borderRadius:"50%",background:attStyle?attStyle.color:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:9,fontWeight:800,color:C.white}}>{st.avatar[0]}</div>
                        <span style={{fontSize:12,color:attStyle?attStyle.color:C.blue2,fontWeight:700}}>{st.name.split(" ")[0]}{attStyle?" "+attStyle.icon:""}</span>
                      </div>
                    );})}
                  </div>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
                    {[
                      {label:"Editar",icon:<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>,action:()=>{setEditCls(c);setHighlightCls(null);},disabled:false,color:"linear-gradient(135deg,#2E7D32,#43A047,#65CE5A)"},
                      {label:"Asistencia",icon:<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><polyline points="17 11 19 13 23 9"/></svg>,action:()=>{setAtt({...c,attendanceLog:c.attendanceLog||[]});setHighlightCls(null);},disabled:isNextComboPending(c,students,greyScope),color:"linear-gradient(135deg,#2E7D32,#43A047,#65CE5A)"},
                      {label:c.paused||c.cancelType==="paused"?"▶ Reanudar":"⏸ Pausar",icon:<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">{c.paused||c.cancelType==="paused"?<polygon points="5 3 19 12 5 21 5 3"/>:<g><line x1="10" y1="4" x2="10" y2="20"/><line x1="14" y1="4" x2="14" y2="20"/></g>}</svg>,action:()=>{if(c.paused||c.cancelType==="paused"){setShowResume(c);}else{setShowPause(c);}setHighlightCls(null);},disabled:c.date<WEEK_AGO,color:c.date<WEEK_AGO?"#ccc":c.paused||c.cancelType==="paused"?"linear-gradient(135deg,#2E7D32,#43A047)":"linear-gradient(135deg,#E65100,#FF8F00)"},
                      {label:c.cancelled&&c.cancelType==="cancelled_reprog"&&!c.rescheduledTo?"Asignar fecha":c.cancelled?"Reactivar":"Reprogramar / Cancelar",icon:<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="17" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="9" y1="15" x2="15" y2="15"/></svg>,action:()=>{if(c.cancelled&&c.cancelType==="cancelled_reprog"&&!c.rescheduledTo){setShowCancel(c);}else if(c.cancelled){onSaveClass({...c,cancelled:false,cancelType:null,rescheduledTo:null,applyToAll:false,_reactivating:true},true);}else{setShowCancel(c);}setHighlightCls(null);},disabled:(c.cancelled&&c.cancelType==="cancelled_reprog"&&!c.rescheduledTo)?false:c.date<WEEK_AGO,color:(c.cancelled&&c.cancelType==="cancelled_reprog"&&!c.rescheduledTo)?"linear-gradient(135deg,#1565C0,#42A5F5)":c.date<WEEK_AGO?"#ccc":c.cancelled&&!c.rescheduledTo?"linear-gradient(135deg,#1565C0,#42A5F5)":c.cancelled?"linear-gradient(135deg,#1565C0,#42A5F5)":"linear-gradient(135deg,#E65100,#FF8F00)"},
                    ].map(btn=>(
                      <button key={btn.label} onClick={btn.disabled?null:btn.action} disabled={btn.disabled} style={{display:"flex",alignItems:"center",justifyContent:"center",gap:8,padding:"13px",borderRadius:14,border:"none",background:btn.disabled?"#E0E0E0":(btn.color||"linear-gradient(135deg,#2E7D32,#43A047,#65CE5A)"),color:btn.disabled?"#9E9E9E":"#fff",fontSize:13,cursor:btn.disabled?"not-allowed":"pointer",fontWeight:700,boxShadow:btn.disabled?"none":"0 4px 12px rgba(0,0,0,0.15)"}}>
                        {btn.icon}{btn.label}{btn.disabled?" 🔒":""}
                      </button>
                    ))}
                  </div>
                  {/* Agregar día al combo: classes with a current combo */}
                  {onAddComboDay&&hasCurrentComboForDayAddition({series:(rawClasses||classes).find(cl=>cl.id===(c._seriesId||c.id)),students,todayDate:todayIso(),knownSeriesIds:new Set((rawClasses||classes).map(cl=>cl.id))})&&(
                    <button onClick={()=>{setAddDayFor(c._seriesId||c.id);setHighlightCls(null);}} style={{width:"100%",marginTop:8,padding:"13px",borderRadius:14,border:"1.5px solid #1565C0",background:"#fff",color:"#1565C0",fontSize:14,cursor:"pointer",fontWeight:800}}>
                      ➕ Agregar día al combo
                    </button>
                  )}
                  {/* Renovar Combo button for gray classes */}
                  {(()=>{
                    // Use selDay (the currently selected date) to check if this is a gray class
                    const clsForCheck={...c,date:selDay};
                    const needsRenewal=isNextComboPending(clsForCheck,students,greyScope);
                    if(!needsRenewal) return null;
                    const handleRenovar=()=>{
                      // Fail-fast, before any onUpdateStudent write below: if this class has a
                      // student with a renewable class-package combo but no valid weekly calendar,
                      // the loop below would otherwise silently write a new combo with dates:[]
                      // (an invented "renewal" the class was never actually configured to support).
                      // Checked once here, for the whole class, so an invalid calendar blocks every
                      // student's renewal rather than only the per-student date list coming up empty.
                      const classDowSetRenovar=classDowSetFrom(c.days||[]);
                      // Only combos of THIS class are ever renewed (never another class's, never before a current mensual).
                      const renewableCombosOf=(st)=>classCombosOfCard(st,clsForCheck,greyScope).filter(x=>x.total>0&&x.packType!=="mensual"&&x.packType!=="individual");
                      const hasRenewableCombo=(c.students||[]).some(sid=>{
                        const st=students.find(s=>s.id===sid);
                        if(!st) return false;
                        return renewableCombosOf(st).length>0;
                      });
                      if(hasRenewableCombo&&classDowSetRenovar.size===0){
                        alert(NO_CALENDAR_PAGO_MESSAGE);
                        return;
                      }
                      onUpdateStudent&&(c.students||[]).forEach(sid=>{
                        const st=students.find(s=>s.id===sid);
                        if(!st) return;
                        const combos=st.combos||[];
                        const classCombos=renewableCombosOf(st);
                        const lastCombo=classCombos[classCombos.length-1];
                        if(!lastCombo) return;
                        // Use real occurrences from the class
                        const parentCls=(rawClasses||classes).find(cl=>cl.id===(c._seriesId||c.id));
                        const realOcc=(parentCls?.occurrences||[]).filter(d=>d>=selDay);
                        const newDates=realOcc.slice(0,lastCombo.total);
                        if(newDates.length===0){
                          // classDowSetFrom filters through normalizeValidClassDays — guaranteed
                          // real weekday numbers or genuinely empty, never a Set{undefined} that
                          // would scan forever without matching. No valid calendar: never fall
                          // back to "match every day" — leave newDates empty rather than inventing
                          // a calendar this class was never actually configured with.
                          const dowSet=classDowSetFrom(c.days||[]);
                          if(dowSet.size>0){
                            let cur=new Date(selDay+"T12:00:00");
                            // Bounded like buildRenewalDates: with a real weekday, lastCombo.total
                            // matches always land within lastCombo.total*7 days.
                            for(let scanned=0;newDates.length<lastCombo.total&&scanned<=lastCombo.total*7+7;scanned++){
                              if(dowSet.has(cur.getDay())){
                                newDates.push(cur.getFullYear()+"-"+String(cur.getMonth()+1).padStart(2,"0")+"-"+String(cur.getDate()).padStart(2,"0"));
                              }
                              cur.setDate(cur.getDate()+1);
                            }
                          }
                        }
                        const newCombo={id:combos.length+1,total:lastCombo.total,packType:lastCombo.packType||"combo",sourceClassId:c._seriesId||c.id,used:0,paid:false,paidCount:0,date:newDates[0]||selDay,amount:lastCombo.amount,dates:newDates,payments:[]};
                        onUpdateStudent({...st,combos:[...combos,newCombo]});
                      });
                      setHighlightCls(null);
                    };
                    return (
                      <button onClick={handleRenovar} style={{width:"100%",marginTop:8,padding:"13px",borderRadius:14,border:"none",background:"linear-gradient(135deg,#1565C0,#1976D2)",color:"#fff",fontSize:14,cursor:"pointer",fontWeight:800,display:"flex",alignItems:"center",justifyContent:"center",gap:8}}>
                        🔄 Renovar Combo desde esta fecha
                      </button>
                    );
                  })()}
                </div>
              </div>
            );
          })()}
        </div>
      )}

      {viewMode==="week"&&(()=>{
        const HOURS=Array.from({length:17},(_,i)=>i+6); // 6-22
        const HOUR_HEIGHT=90;
        const fmtHourLabel=(h)=>h<12?h+" AM":(h===12?"12 PM":(h-12)+" PM");
        const timeToMins=(t)=>{if(!t)return null;const[h,m]=(t).split(":").map(Number);return h*60+(m||0);};
        return (
          <div style={{display:"flex",flexDirection:"column",height:"100%",overflow:"hidden",background:C.bg}}>
            {/* Week nav */}
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"10px 16px 8px",background:C.white,flexShrink:0,boxShadow:"0 1px 0 "+C.border}}>
              <button onClick={()=>setWeekOffset(w=>w-1)} style={{background:C.bg,border:"1px solid "+C.border,borderRadius:10,width:36,height:36,cursor:"pointer",color:C.blue2,fontWeight:800,fontSize:18,display:"flex",alignItems:"center",justifyContent:"center"}}>{"<"}</button>
              <div style={{fontSize:15,fontWeight:800,color:C.text}}>{weekLabel()}</div>
              <button onClick={()=>setWeekOffset(w=>w+1)} style={{background:C.bg,border:"1px solid "+C.border,borderRadius:10,width:36,height:36,cursor:"pointer",color:C.blue2,fontWeight:800,fontSize:18,display:"flex",alignItems:"center",justifyContent:"center"}}>{">"}</button>
            </div>
            {/* Day selector row */}
            <div style={{display:"flex",padding:"10px 16px",gap:4,background:C.white,flexShrink:0,borderBottom:"1px solid "+C.border}}>
              {weekDays.map((day,i)=>{
                const ds=fmt(day); const isToday=ds===TODAY_DATE; const isSel=ds===selDay;
                const dayCls=classes.filter(c=>c.date===ds);
                return (
                  <div key={i} onClick={()=>setSelDay(ds)} style={{flex:1,textAlign:"center",cursor:"pointer"}}>
                    <div style={{borderRadius:12,padding:"8px 2px",background:isSel?"linear-gradient(135deg,"+C.blue2+","+C.blue3+")":isToday?C.blueL:"transparent",border:isToday&&!isSel?"2px solid "+C.blue2:"2px solid transparent"}}>
                      <div style={{fontSize:18,fontWeight:900,color:isSel?C.white:isToday?C.blue2:C.text,lineHeight:1}}>{day.getDate()}</div>
                      <div style={{fontSize:9,fontWeight:700,color:isSel?"rgba(255,255,255,0.8)":C.mutedDark,marginTop:2}}>{wDShort[day.getDay()].toUpperCase()}</div>
                      {dayCls.length>0&&(
                        <div style={{display:"flex",gap:2,justifyContent:"center",marginTop:3}}>
                          {dayCls.length<=3?dayCls.map((c,ci)=>{
                            const dotColor=isSel?"rgba(255,255,255,0.8)":c.paused||c.cancelType==="paused"?"#E65100":c.cancelled&&c.cancelType==="cancelled"?"#E53935":c.cancelled&&c.cancelType==="cancelled_reprog"?"#2E7D32":C.blue2;
                            return <div key={ci} style={{width:5,height:5,borderRadius:"50%",background:dotColor}}/>;
                          }):(
                            <span style={{fontSize:9,fontWeight:700,color:isSel?C.white:C.blue2}}>{dayCls.length}</span>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            {/* Timeline - absolute positioned */}
            <div style={{overflowY:"auto",flex:1,paddingBottom:"calc(120px + env(safe-area-inset-bottom, 34px))"}}>
              <div style={{position:"relative",minHeight:HOURS.length*HOUR_HEIGHT}}>
                {/* Hour grid lines + buttons */}
                {HOURS.map((hourVal,hi)=>(
                  <div key={hourVal} style={{position:"absolute",top:hi*HOUR_HEIGHT,left:0,right:0,height:HOUR_HEIGHT,borderBottom:"1px solid "+C.border,display:"flex",alignItems:"flex-start",pointerEvents:"none"}}>
                    <div style={{width:56,flexShrink:0,padding:"6px 6px 0",display:"flex",flexDirection:"column",alignItems:"center",gap:3,pointerEvents:"all"}}>
                      <span style={{fontSize:11,fontWeight:600,color:C.mutedDark}}>{fmtHourLabel(hourVal)}</span>
                      <button onClick={()=>{setGridNewTime({date:selDay,time:String(hourVal).padStart(2,"0")+":00",timeEnd:String(hourVal+1).padStart(2,"0")+":00"});setShowNew(true);}}
                        style={{width:24,height:24,borderRadius:7,background:C.blueL,border:"1px solid "+C.border,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke={C.blue2} strokeWidth="2.8" strokeLinecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
                      </button>
                    </div>
                  </div>
                ))}
                {/* Classes - absolutely positioned with collision detection */}
                {(()=>{
                  const dayCls=classes.filter(c=>c.date===selDay).map(c=>({
                    ...c,
                    startMins:timeToMins(c.time)||360,
                    endMins:timeToMins(c.timeEnd)||(timeToMins(c.time)||360)+60,
                    col:0,totalCols:1,
                  }));
                  // Assign columns for overlapping classes
                  dayCls.forEach((c,i)=>{
                    const overlapping=dayCls.filter((o,j)=>j<i&&o.startMins<c.endMins&&o.endMins>c.startMins);
                    const usedCols=new Set(overlapping.map(o=>o.col));
                    let col=0; while(usedCols.has(col)) col++;
                    c.col=col;
                    const allOverlap=dayCls.filter((o,j)=>j!==i&&o.startMins<c.endMins&&o.endMins>c.startMins);
                    c.totalCols=Math.max(allOverlap.length+1,col+1);
                  });
                  // Second pass to normalize totalCols within each overlap group
                  dayCls.forEach(c=>{
                    const group=dayCls.filter(o=>o.startMins<c.endMins&&o.endMins>c.startMins);
                    const maxCols=Math.max(...group.map(o=>o.col))+1;
                    group.forEach(o=>o.totalCols=maxCols);
                  });
                  const LEFT=60; const RIGHT=8;
                  return dayCls.map(c=>{
                    const durMins=Math.max(30,c.endMins-c.startMins);
                    const offsetFromStart=c.startMins-(HOURS[0]*60);
                    const topPx=(offsetFromStart/60)*HOUR_HEIGHT+2;
                    const heightPx=Math.max(36,(durMins/60)*HOUR_HEIGHT-4);
                    const colW=`calc((100% - ${LEFT}px - ${RIGHT}px) / ${c.totalCols} - 4px)`;
                    const colL=`calc(${LEFT}px + (100% - ${LEFT}px - ${RIGHT}px) / ${c.totalCols} * ${c.col} + ${c.col*2}px)`;
                    const agSt=resolveAgendaCardStatus(c,students,classes,TODAY_DATE);
                    const agMenu=resolveAgendaMenu(c,agSt,WEEK_AGO);
                    const rvInfo=revertInfoOf(c,agMenu);
                    const cvRel=releaseCandidateOf(c);
                    const cv=cvRel?{...c,cancelled:false,cancelType:null,rescheduledTo:null,paused:false}:c;
                    const cvGrey=!!cvRel||isNextComboPending(c,students,greyScope);
                    const canOpenMenu=!agMenu.readOnly||!!rvInfo||!!cvRel;
                    const reprogTo=c.rescheduledTo||agSt.reprogSettledTo;
                    return (
                      <div key={c._virtualId||c.id} onClick={canOpenMenu?()=>setHighlightCls((c._virtualId||c.id)===highlightCls?null:(c._virtualId||c.id)):undefined}
                        style={{position:"absolute",top:topPx,left:colL,width:colW,height:heightPx,background:cv.paused||cv.cancelType==="paused"?"#FFF3E0":cv.cancelled&&cv.cancelType==="cancelled"?"#FFF0F0":cv.cancelled&&cv.cancelType==="cancelled_reprog"&&reprogTo?"#E8F5E9":cv.cancelled&&cv.cancelType==="cancelled_reprog"?"#E3F2FD":cvGrey?"#F5F5F5":C.white,borderRadius:12,padding:"6px 10px",border:"1.5px solid "+(highlightCls===(c._virtualId||c.id)?C.blue2:cvGrey?"#BDBDBD":C.border),cursor:canOpenMenu?"pointer":"default",boxShadow:"0 2px 8px rgba(44,94,247,0.10)",overflow:"hidden",borderLeft:"4px solid "+(cv.paused||cv.cancelType==="paused"?"#E65100":cv.cancelled&&cv.cancelType==="cancelled"?"#C62828":cv.cancelled&&cv.cancelType==="cancelled_reprog"&&reprogTo?"#2E7D32":cv.cancelled&&cv.cancelType==="cancelled_reprog"?"#1565C0":cvGrey?"#BDBDBD":C.blue2),zIndex:2,opacity:cvGrey?0.7:1}}>
                        <div style={{display:"flex",alignItems:"center",gap:4,overflow:"hidden"}}>
                          <div style={{fontSize:13,fontWeight:800,color:cv.paused||cv.cancelType==="paused"?"#E65100":cv.cancelled&&cv.cancelType==="cancelled"?"#C62828":cv.cancelled&&cv.cancelType==="cancelled_reprog"&&reprogTo?"#2E7D32":cv.cancelled&&cv.cancelType==="cancelled_reprog"?"#1565C0":cvGrey?"#9E9E9E":C.text,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis",flex:1}}>{c.title}{cv.paused||cv.cancelType==="paused"?" (Pausada)":cv.cancelled&&cv.cancelType==="cancelled"?" (Cancelada)":cv.cancelled&&cv.cancelType==="cancelled_reprog"&&reprogTo?" (Reprogramada)":cv.cancelled&&cv.cancelType==="cancelled_reprog"?" (A Reprogramar)":""}</div>
                          {agendaPaymentChip(agSt.payment,9)}
                          {cvGrey&&<span style={{fontSize:9,padding:"2px 5px",borderRadius:8,background:"#EEEEEE",color:"#757575",fontWeight:700,flexShrink:0}}>Sin pagar</span>}
                          {rvInfo&&<span style={{fontSize:9,padding:"2px 6px",borderRadius:8,background:highlightCls===(c._virtualId||c.id)?C.blue2:"#F0F2FF",color:highlightCls===(c._virtualId||c.id)?"#fff":C.blue2,fontWeight:700,flexShrink:0}}>{highlightCls===(c._virtualId||c.id)?"Cerrar":"Opciones"}</span>}
                        </div>
                        <div style={{fontSize:11,color:C.mutedDark,marginTop:1}}>{c.time+(c.timeEnd?" – "+c.timeEnd:"")} · {c.court}</div>
                        {cv.cancelled&&cv.cancelType==="cancelled_reprog"&&reprogTo&&<div style={{fontSize:10,color:"#2E7D32",marginTop:1}}>📅 Reprogramada al {fmtDate(reprogTo)}</div>}
                        {cvRel&&<div style={{fontSize:10,color:"#757575",marginTop:1}}>Clase dada el {fmtDate(cvRel.destination)}</div>}
                        {(()=>{const log=(c.attendanceLog||[]).find(e=>e.date===c.date);if(!log)return null;const {ausenteDada,aReprogramar}=resolveClassAttendanceBadgeCounts(students,c._seriesId||c.id,c.date,log);if(!ausenteDada&&!aReprogramar)return null;return(<div style={{display:"flex",gap:4,marginTop:4,flexWrap:"wrap"}}>{ausenteDada>0&&<span style={{fontSize:11,padding:"3px 8px",borderRadius:10,background:"#FFF3E0",color:"#E65100",fontWeight:700}}>✗ Ausente-Dada</span>}{aReprogramar>0&&<span style={{fontSize:11,padding:"3px 8px",borderRadius:10,background:"#FFF8E1",color:"#F57F17",fontWeight:700}}>↩ A Reprogramar</span>}</div>);})()}
                        {heightPx>52&&<div style={{display:"flex",gap:3,marginTop:4,flexWrap:"wrap"}}>
                          {(c.students||[]).map(sid=>{const st=students.find(s=>s.id===sid);if(!st)return null;const attSt=getAttendanceChipStatus(c,sid);const attStyle=attSt&&ATT_CHIP_STYLE[attSt];return (
                            <div key={sid} style={{display:"flex",alignItems:"center",gap:3,background:attStyle?attStyle.bg:C.blueL,borderRadius:20,padding:"2px 6px 2px 3px"}}>
                              <div style={{width:14,height:14,borderRadius:"50%",background:attStyle?attStyle.color:C.blue2,display:"flex",alignItems:"center",justifyContent:"center",fontSize:7,fontWeight:800,color:C.white}}>{st.avatar[0]}</div>
                              <span style={{fontSize:10,color:attStyle?attStyle.color:C.blue2,fontWeight:600}}>{st.name.split(" ")[0]}{attStyle?" "+attStyle.icon:""}</span>
                            </div>
                          );})}
                        </div>}
                      </div>
                    );
                  });
                })()}
              {/* Class detail modal */}
              {highlightCls&&(()=>{
                const c=classes.find(x=>(x._virtualId||x.id)===highlightCls);
                if(!c) return null;
                {const rc=releaseCandidateOf(c);if(rc) return renderReleaseModal(c,rc);}
                if(resolveAgendaMenu(c,resolveAgendaCardStatus(c,students,classes,TODAY_DATE),WEEK_AGO).readOnly) return renderRevertModal(c);
                return (
                  <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.45)",zIndex:99,display:"flex",alignItems:"center",justifyContent:"center",padding:"0 16px"}} onClick={()=>setHighlightCls(null)}>
                    <div style={{background:C.white,borderRadius:24,padding:"20px 20px 24px",width:"100%",boxShadow:"0 20px 60px rgba(0,0,0,0.25)"}} onClick={e=>e.stopPropagation()}>
                      {/* Header */}
                      <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:12}}>
                        <div>
                          <div style={{fontWeight:900,fontSize:20,color:C.text}}>{c.title}</div>
                          <div style={{fontSize:13,color:C.mutedDark,marginTop:2}}>{c.time+(c.timeEnd?" – "+c.timeEnd:"")} · {c.court}</div>
                        </div>
                        <div style={{display:"flex",gap:8}}>
                          <button onClick={()=>{setConfirmDelete(c);setHighlightCls(null);}} style={{width:36,height:36,borderRadius:"50%",background:"#FFEBEE",border:"none",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#C62828" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
                          </button>
                          <button onClick={()=>setHighlightCls(null)} style={{width:36,height:36,borderRadius:"50%",background:C.bg,border:"none",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={C.mutedDark} strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                          </button>
                        </div>
                      </div>
                      {/* Students */}
                      <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:18}}>
                        {(c.students||[]).map(sid=>{const st=students.find(s=>s.id===sid);if(!st)return null;const attSt=getAttendanceChipStatus(c,sid);const attStyle=attSt&&ATT_CHIP_STYLE[attSt];return (
                          <div key={sid} style={{display:"flex",alignItems:"center",gap:5,background:attStyle?attStyle.bg:C.blueL,borderRadius:20,padding:"4px 10px 4px 4px"}}>
                            <div style={{width:22,height:22,borderRadius:"50%",background:attStyle?attStyle.color:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:9,fontWeight:800,color:C.white}}>{st.avatar[0]}</div>
                            <span style={{fontSize:12,color:attStyle?attStyle.color:C.blue2,fontWeight:700}}>{st.name.split(" ")[0]}{attStyle?" "+attStyle.icon:""}</span>
                          </div>
                        );})}
                      </div>
                      {/* Action buttons */}
                      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
                        {[
                          {label:"Editar",icon:<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>,action:()=>{setEditCls(c);setHighlightCls(null);},color:"linear-gradient(135deg,#2E7D32,#43A047,#65CE5A)"},
                          {label:"Asistencia",icon:<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><polyline points="17 11 19 13 23 9"/></svg>,action:()=>{setAtt({...c,attendanceLog:c.attendanceLog||[]});setHighlightCls(null);},color:"linear-gradient(135deg,#2E7D32,#43A047,#65CE5A)"},
                          {label:c.paused||c.cancelType==="paused"?"▶ Reanudar":"⏸ Pausar",icon:<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">{c.paused||c.cancelType==="paused"?<polygon points="5 3 19 12 5 21 5 3"/>:<g><line x1="10" y1="4" x2="10" y2="20"/><line x1="14" y1="4" x2="14" y2="20"/></g>}</svg>,action:()=>{if(c.paused||c.cancelType==="paused"){setShowResume(c);}else{setShowPause(c);}setHighlightCls(null);},disabled:c.date<WEEK_AGO,color:c.date<WEEK_AGO?"#ccc":c.paused||c.cancelType==="paused"?"linear-gradient(135deg,#2E7D32,#43A047)":"linear-gradient(135deg,#E65100,#FF8F00)"},
                          {label:c.cancelled&&c.cancelType==="cancelled_reprog"&&!c.rescheduledTo?"Asignar fecha":c.cancelled?"Reactivar":"Reprogramar / Cancelar",icon:<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="17" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="9" y1="15" x2="15" y2="15"/></svg>,action:()=>{if(c.cancelled&&c.cancelType==="cancelled_reprog"&&!c.rescheduledTo){setShowCancel(c);}else if(c.cancelled){onSaveClass({...c,cancelled:false,cancelType:null,rescheduledTo:null,applyToAll:false,_reactivating:true},true);}else{setShowCancel(c);}setHighlightCls(null);},disabled:(c.cancelled&&c.cancelType==="cancelled_reprog"&&!c.rescheduledTo)?false:c.date<WEEK_AGO,color:(c.cancelled&&c.cancelType==="cancelled_reprog"&&!c.rescheduledTo)?"linear-gradient(135deg,#1565C0,#42A5F5)":c.date<WEEK_AGO?"#ccc":c.cancelled&&!c.rescheduledTo?"linear-gradient(135deg,#1565C0,#42A5F5)":c.cancelled?"linear-gradient(135deg,#1565C0,#42A5F5)":"linear-gradient(135deg,#E65100,#FF8F00)"},
                        ].map(btn=>(
                          <button key={btn.label} onClick={btn.action} style={{display:"flex",alignItems:"center",justifyContent:"center",gap:8,padding:"13px",borderRadius:14,border:"none",background:btn.color||"linear-gradient(135deg,#2E7D32,#43A047,#65CE5A)",color:"#fff",fontSize:13,cursor:"pointer",fontWeight:700,boxShadow:"0 4px 12px rgba(0,0,0,0.15)"}}>
                            {btn.icon}{btn.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                );
              })()}
            </div>
            </div>
            {/* Selected day label */}
            <div style={{position:"absolute",bottom:72,left:0,right:0,padding:"6px 16px",pointerEvents:"none"}}>
              <div style={{fontSize:13,fontWeight:800,color:C.blue2}}>{wD[new Date(selDay+"T12:00:00").getDay()]+" "+new Date(selDay+"T12:00:00").getDate()+" de "+mN[new Date(selDay+"T12:00:00").getMonth()]+" | "+classes.filter(c=>c.date===selDay).length+" clase"+(classes.filter(c=>c.date===selDay).length!==1?"s":"")}</div>
            </div>
          </div>
        );
      })()}

      <button onClick={()=>setShowNew(true)} style={{position:"fixed",bottom:"calc(var(--nav-h) + var(--safe-bottom) + 12px)",right:20,width:56,height:56,borderRadius:"50%",border:"none",background:"linear-gradient(135deg,#52C048,#65CE5A)",color:C.white,fontSize:28,cursor:"pointer",zIndex:50,display:"flex",alignItems:"center",justifyContent:"center"}}>+</button>
      {/* Edit scope modal */}
      {editScopeData&&(
        <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.55)",zIndex:600,display:"flex",alignItems:"center",justifyContent:"center",padding:"0 20px"}}>
          <div style={{background:"#fff",borderRadius:20,padding:24,width:"100%",boxShadow:"0 20px 60px rgba(0,0,0,0.3)"}}>
            <div style={{fontSize:17,fontWeight:800,color:C.text,marginBottom:6}}>¿Aplicar cambios a?</div>
            <div style={{fontSize:13,color:C.mutedDark,marginBottom:20}}>Esta es una clase recurrente. ¿El cambio aplica solo a esta fecha o a toda la serie?</div>
            {(()=>{
              // BUG-AGENDA-05: days, time, court, title and students exist only for the whole series — "Solo esta clase"
              // refuses them (handleSaveClass re-checks on the latest state). Moving one date is "Reprogramar".
              const scopeSeries=(rawClasses||classes).find(c2=>c2.id===(editScopeData._seriesId||editScopeData.id));
              // Stage 2.2: time and court are saved for this date only; days, title and students stay series-wide.
              const singleDateChanges=singleDateRefusedChanges(scopeSeries,editScopeData,students.map(s=>s.id));
              const singleDateBlocked=singleDateChanges.length>0;
              // Stage 0 (BUG-AGENDA-05): "A Todas las Clases" is refused when it would leave future combo/individual dates
              // without a card, or remove a student with history (handleSaveClass re-checks on the latest state).
              const lostCards=comboDatesLeftWithoutCard({series:scopeSeries,students,nextOccurrences:editScopeData.occurrences,todayDate:todayIso()});
              const removalBlocked=studentRemovalBlock({series:scopeSeries,students,nextStudentIds:editScopeData.students});
              const allBlocked=lostCards.length>0||removalBlocked.length>0;
              return (
            <div style={{display:"flex",flexDirection:"column",gap:10}}>
              <button disabled={singleDateBlocked} onClick={()=>{const r=onSaveClass({...editScopeData,_singleDate:true},true);const msg=editRefusalMessage(r);if(msg){alert(msg);return;}setEditScopeData(null);setEditCls(null);}} style={{padding:"14px",borderRadius:12,border:"1.5px solid "+C.border,background:C.blueL,color:C.blue2,cursor:singleDateBlocked?"not-allowed":"pointer",opacity:singleDateBlocked?0.5:1,fontSize:14,fontWeight:700,textAlign:"left"}}>
                📅 Solo esta clase ({editScopeData.date})
              </button>
              {singleDateBlocked&&<div role="alert" style={{fontSize:12,color:"#C62828",fontWeight:600}}>{singleDateEditMessage(singleDateChanges)}</div>}
              <button disabled={allBlocked} onClick={()=>{const r=onSaveClass({...seriesEditFromCard({series:scopeSeries,card:editCls,edited:editScopeData}),applyToAll:true},true);const msg=editRefusalMessage(r);if(msg){alert(msg);return;}setEditScopeData(null);setEditCls(null);}} style={{padding:"14px",borderRadius:12,border:"none",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",color:"#fff",cursor:allBlocked?"not-allowed":"pointer",opacity:allBlocked?0.5:1,fontSize:14,fontWeight:700,textAlign:"left"}}>
                🔄 A Todas las Clases
              </button>
              {lostCards.length>0&&<div role="alert" style={{fontSize:12,color:"#C62828",fontWeight:600}}>{weekdayChangeMessage(lostCards)}</div>}
              {removalBlocked.length>0&&<div role="alert" style={{fontSize:12,color:"#C62828",fontWeight:600}}>{studentRemovalMessage(removalBlocked)}</div>}
              <button onClick={()=>setEditScopeData(null)} style={{padding:"12px",borderRadius:12,border:"1.5px solid "+C.border,background:"#fff",color:C.mutedDark,cursor:"pointer",fontSize:13,fontWeight:600}}>Cancelar</button>
            </div>
              );
            })()}
          </div>
        </div>
      )}

      {editCls&&<EditClassScreen key={editCls._virtualId||editCls.id+"_"+editCls.date} cls={editCls} students={students} onClose={()=>setEditCls(null)} onSave={(u)=>{
        // Check if this is a recurring class (has days array with values)
        const isRecurring=editCls.days&&editCls.days.length>0;
        if(isRecurring){
          setEditScopeData(u);
        } else {
          const msg=editRefusalMessage(onSaveClass(u,true));
          if(msg){alert(msg);return;}
          setEditCls(null);
        }
      }} onCreateStudent={onAddStudent} packages={packages} onDelete={(id)=>{const realId=editCls?._seriesId||id;onDeleteClass&&onDeleteClass({seriesId:realId,scope:"all"});setEditCls(null);}}/>}

      {/* Custom delete confirmation modal */}
      {confirmDelete&&(
        <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.5)",zIndex:999,display:"flex",alignItems:"center",justifyContent:"center",padding:"0 20px"}}>
          <div style={{background:"#fff",borderRadius:20,padding:24,width:"100%",boxShadow:"0 20px 60px rgba(0,0,0,0.25)"}}>
            <div style={{width:48,height:48,borderRadius:"50%",background:"#FFEBEE",display:"flex",alignItems:"center",justifyContent:"center",margin:"0 auto 16px"}}>
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#C62828" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
            </div>
            <div style={{fontSize:17,fontWeight:800,color:"#0D1B4B",textAlign:"center",marginBottom:8}}>Eliminar clase</div>
            <div style={{fontSize:14,color:"#6B7BAD",textAlign:"center",marginBottom:24,lineHeight:1.5}}>Todas las instancias o instancias futuras de <strong>{confirmDelete.title}</strong> serán eliminadas del calendario. Esta acción no se puede deshacer.</div>
            {/* Safe deletion: the same buttons' styles, stacked. "Futuras" = from this card's date on. */}
            <div style={{display:"flex",flexDirection:"column",gap:10}}>
              <button onClick={()=>{const r=onDeleteClass&&onDeleteClass({seriesId:confirmDelete._seriesId||confirmDelete.id,scope:"all"});if(r&&r.status==="refused"&&r.reason==="write-pending"){alert(noticeMessage("write-pending"));return;}setConfirmDelete(null);}} style={{padding:"13px",borderRadius:12,border:"none",background:"linear-gradient(135deg,#C62828,#E53935)",color:"#fff",cursor:"pointer",fontSize:14,fontWeight:800}}>Eliminar todas las instancias</button>
              <button onClick={()=>{const r=onDeleteClass&&onDeleteClass({seriesId:confirmDelete._seriesId||confirmDelete.id,scope:"future",fromDate:confirmDelete.date});if(r&&r.status==="refused"&&r.reason==="write-pending"){alert(noticeMessage("write-pending"));return;}setConfirmDelete(null);}} style={{padding:"13px",borderRadius:12,border:"none",background:"linear-gradient(135deg,#C62828,#E53935)",color:"#fff",cursor:"pointer",fontSize:14,fontWeight:800}}>Eliminar las instancias futuras</button>
              <button onClick={()=>setConfirmDelete(null)} style={{padding:"13px",borderRadius:12,border:"1.5px solid #E0E7FF",background:"#fff",cursor:"pointer",fontSize:14,color:"#6B7BAD",fontWeight:700}}>Cancelar</button>
            </div>
          </div>
        </div>
      )}
      {showResume&&<ResumeModal cls={showResume} onClose={()=>setShowResume(null)} students={students} classes={classes} onResume={runResumeOperation}/>}
            {showPause&&<PauseModal cls={showPause} onClose={()=>setShowPause(null)} onPause={({cls:pauseCls,resumeDate:rDate})=>{
        // _plannedResumeDate (when given) is recorded durably as
        // `plannedResume` on the class row in this SAME write — see
        // handleSaveClass's paused branch and the durable-detection effect
        // above, which replace the old in-memory-only pendingResume roundtrip.
        onSaveClass({...pauseCls,cancelled:false,cancelType:"paused",paused:true,applyToAll:false,_plannedResumeDate:rDate||null},true);
      }}/>}
      {addDayFor&&(rawClasses||classes).find(cl=>cl.id===addDayFor)&&<AddComboDayModal series={(rawClasses||classes).find(cl=>cl.id===addDayFor)} classes={rawClasses||classes} students={students} onConfirm={onAddComboDay} onClose={()=>setAddDayFor(null)}/>}
      {showCancel&&<CancelReprogModal cls={showCancel} series={(rawClasses||classes).find(c2=>c2.id===(showCancel._seriesId||showCancel.id))} knownSeriesIds={new Set((rawClasses||classes).map(c2=>c2.id))} onClose={()=>setShowCancel(null)} onSave={(u)=>{const r=onSaveClass(u,true);if(u._endOfPackage&&r&&r.status==="end-of-package-unavailable") return r;setShowCancel(null);return r;}} students={students} onUpdateStudent={onUpdateStudent}/>}
      {showNew&&<NewClassModal onClose={()=>{setShowNew(false);setGridNewTime(null);setWeekOffset(0);}} onSave={onSaveClass} existingClasses={classes} students={students} dateLabel={viewMode==="month"?selLabel:weekLabel()} onCreateStudent={onAddStudent} prefill={gridNewTime||(viewMode==="month"?{date:selDay}:null)} courts={courts} packages={packages} onAddPackage={(pkg)=>{if(typeof onAddPackage==="function")onAddPackage(pkg);}}/>}
      {att&&<AttModal att={att} students={students} onAttendance={onAttendance} onAbsenceNotice={onAbsenceNotice} onClose={()=>setAtt(null)}/>}
    </div>
  );
}

function CreateGroupScreen({ students, onClose, onCreate }) {
  const [step,setStep]=useState(1);
  const [gName,setGName]=useState("");
  const [selM,setSelM]=useState([]);
  // onCreate returns false when the group could not be saved on this device: stay here and say so.
  const [saveError,setSaveError]=useState(false);
  const toggleM=(id)=>setSelM(p=>p.includes(id)?p.filter(x=>x!==id):[...p,id]);
  if(step===1) return (
    <div style={{flex:1,display:"flex",flexDirection:"column",background:C.bg}}>
      <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"14px 16px",display:"flex",alignItems:"center",gap:12}}>
        <button onClick={onClose} style={{background:C.whiteA,border:"none",borderRadius:"50%",width:32,height:32,cursor:"pointer",color:C.white,fontSize:20,display:"flex",alignItems:"center",justifyContent:"center"}}>{"‹"}</button>
        <span style={{flex:1,fontWeight:800,fontSize:16,color:C.white}}>Nuevo Grupo</span>
        <span style={{fontSize:12,color:C.muted}}>1 / 3</span>
      </div>
      <div style={{flex:1,overflowY:"auto",padding:20}}>
        <div style={{marginBottom:20}}><label style={{fontSize:13,color:C.blue2,fontWeight:700,display:"block",marginBottom:6}}>Nombre del grupo</label><input value={gName} onChange={e=>setGName(e.target.value)} placeholder="Ej: Grupo Mañana 🌅" style={{width:"100%",padding:"14px 16px",borderRadius:12,border:"none",fontSize:14,boxSizing:"border-box",background:C.blueL,color:C.text,outline:"none"}}/></div>
        <button onClick={()=>{if(gName.trim())setStep(2);}} style={{width:"100%",padding:"15px",borderRadius:14,border:"none",background:gName.trim()?"linear-gradient(135deg,#0D1B4B,#1A3DB5)":"#ccc",color:C.white,fontSize:15,cursor:"pointer",fontWeight:800}}>Siguiente →</button>
      </div>
    </div>
  );
  if(step===2) return (
    <div style={{flex:1,display:"flex",flexDirection:"column",background:C.bg}}>
      <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"14px 16px",display:"flex",alignItems:"center",gap:12}}>
        <button onClick={()=>setStep(1)} style={{background:C.whiteA,border:"none",borderRadius:"50%",width:32,height:32,cursor:"pointer",color:C.white,fontSize:20,display:"flex",alignItems:"center",justifyContent:"center"}}>{"‹"}</button>
        <span style={{flex:1,fontWeight:800,fontSize:16,color:C.white}}>Agregar Miembros</span>
        <span style={{fontSize:12,color:C.muted}}>2 / 3</span>
      </div>
      <div style={{flex:1,overflowY:"auto",padding:16}}>
        {students.map(s=>{const sel=selM.includes(s.id);return(
          <div key={s.id} onClick={()=>toggleM(s.id)} style={{display:"flex",alignItems:"center",gap:12,padding:"12px 14px",borderRadius:14,background:sel?C.blueL:C.white,border:"1.5px solid "+(sel?C.blue2:C.border),marginBottom:10,cursor:"pointer"}}>
            <div style={{width:44,height:44,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:13,fontWeight:700,color:C.white,flexShrink:0}}>{s.avatar}</div>
            <div style={{flex:1}}><div style={{fontWeight:700,fontSize:14,color:C.text}}>{s.name}</div><div style={{fontSize:12,color:C.mutedDark}}>{s.sport}</div></div>
            <div style={{width:24,height:24,borderRadius:"50%",border:"2px solid "+(sel?C.blue2:C.border),background:sel?C.blue2:"transparent",display:"flex",alignItems:"center",justifyContent:"center"}}>
              {sel&&<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round"><polyline points="20 6 9 17 4 12"/></svg>}
            </div>
          </div>
        );})}
      </div>
      <div style={{padding:"12px 16px",background:C.white,borderTop:"1px solid "+C.border}}>
        <button onClick={()=>{if(selM.length>0)setStep(3);}} style={{width:"100%",padding:"15px",borderRadius:14,border:"none",background:selM.length>0?"linear-gradient(135deg,#0D1B4B,#1A3DB5)":"#ccc",color:C.white,fontSize:15,cursor:"pointer",fontWeight:800}}>Siguiente →</button>
      </div>
    </div>
  );
  return (
    <div style={{flex:1,display:"flex",flexDirection:"column",background:C.bg}}>
      <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"14px 16px",display:"flex",alignItems:"center",gap:12}}>
        <button onClick={()=>setStep(2)} style={{background:C.whiteA,border:"none",borderRadius:"50%",width:32,height:32,cursor:"pointer",color:C.white,fontSize:20,display:"flex",alignItems:"center",justifyContent:"center"}}>{"‹"}</button>
        <span style={{flex:1,fontWeight:800,fontSize:16,color:C.white}}>Confirmar Grupo</span>
        <span style={{fontSize:12,color:C.muted}}>3 / 3</span>
      </div>
      <div style={{flex:1,overflowY:"auto",padding:20}}>
        <WhiteCard style={{marginBottom:14}}>
          <div style={{fontSize:13,fontWeight:700,color:C.mutedDark,marginBottom:10}}>{"MIEMBROS ("+selM.length+")"}</div>
          {selM.map(sid=>{const st=students.find(s=>s.id===sid);return st?(<div key={sid} style={{display:"flex",alignItems:"center",gap:10,padding:"8px 0",borderBottom:"1px solid "+C.border}}><div style={{width:36,height:36,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:11,fontWeight:700,color:C.white}}>{st.avatar}</div><div style={{fontSize:14,fontWeight:600,color:C.text}}>{st.name}</div></div>):null;})}
        </WhiteCard>
        {saveError&&<div role="alert" style={{background:"#FFF3E0",borderRadius:10,padding:"10px 12px",marginBottom:10,fontSize:13,color:"#E65100",fontWeight:600}}>No se pudo guardar el grupo en este dispositivo, así que no se creó. Intentá de nuevo.</div>}
        <button onClick={()=>{const init=gName.trim().split(" ").slice(0,2).map(w=>w[0]).join("").toUpperCase();setSaveError(false);if(onCreate({id:"g"+Date.now(),name:gName,avatar:init,lastMsg:"Grupo creado",time:"Ahora",isGroup:true,members:selM})===false){setSaveError(true);return;}onClose();}} style={{width:"100%",padding:"15px",borderRadius:14,border:"none",background:"linear-gradient(135deg,"+C.green+",#66BB6A)",color:C.white,fontSize:15,cursor:"pointer",fontWeight:800,marginBottom:10}}>✓ Crear Grupo</button>
        <button onClick={onClose} style={{width:"100%",padding:"15px",borderRadius:14,border:"1.5px solid "+C.border,background:C.white,color:C.mutedDark,fontSize:15,cursor:"pointer",fontWeight:700}}>Cancelar</button>
      </div>
    </div>
  );
}

function Chat({ students, initialTarget, onClearTarget, sendNotification, userId, unreadChats={}, onMarkRead }) {
  const [view,setView]=useState(initialTarget?"chat":"list");
  const [active,setActive]=useState(initialTarget||null);
  const [msg,setMsg]=useState("");
  const [msgs,setMsgs]=useState([]);
  const [isAlert,setIsAlert]=useState(false);
  const [loading,setLoading]=useState(false);
  const [lastMsgTime,setLastMsgTime]=useState({});
  const [showCreate,setShowCreate]=useState(false);
  const [showMembers,setShowMembers]=useState(false);
  // BUG-ISO-01: groups live under this coach's own key; legacy shared groups are adopted only when
  // every member is one of this coach's students (see chatGroupsStorage). Chat is keyed by user id.
  const [groups,setGroups]=useState(()=>loadChatGroups(localStorage,userId,students.map(s=>s.id)));

  useEffect(()=>{
    if(!userId) return;
    supabase.from("messages").select("student_id,created_at").eq("coach_id",userId).order("created_at",{ascending:false})
      .then(({data})=>{
        const times={};
        (data||[]).forEach(m=>{if(!times[m.student_id])times[m.student_id]=m.created_at;});
        setLastMsgTime(times);
      });
  },[userId]);

  useEffect(()=>{
    // BUG-CHAT-03: a group id is not a student id; nothing is read, marked or subscribed for a group.
    if(!active||!userId||isGroupChat(active)) return;
    setLoading(true);
    const studentId=active.id;
    // Mark as read
    supabase.rpc("mark_coach_messages_read",{p_student_id:studentId})
      .then(({error})=>{if(error)console.error("mark read error:",error);});
    onMarkRead&&onMarkRead(String(studentId));
    supabase.from("messages").select("*").eq("coach_id",userId).eq("student_id",studentId).order("created_at",{ascending:true})
      .then(({data})=>{setMsgs(data||[]);setLoading(false);});
    const channel=supabase.channel("chat_"+userId+"_"+studentId)
      .on("postgres_changes",{event:"INSERT",schema:"public",table:"messages",filter:`coach_id=eq.${userId}`},(payload)=>{
        if(payload.new.student_id===studentId){
          setMsgs(p=>[...p,payload.new]);
          setLastMsgTime(p=>({...p,[studentId]:payload.new.created_at}));
        }
      }).subscribe();
    return ()=>supabase.removeChannel(channel);
  },[active,userId]);

  const send=async()=>{
    if(!msg.trim()||!active||!userId||isGroupChat(active)) return;
    const text=msg;setMsg("");
    await supabase.from("messages").insert({coach_id:userId,student_id:active.id,text,from_coach:true,read:false,is_alert:isAlert});
    setLastMsgTime(p=>({...p,[active.id]:new Date().toISOString()}));
    if(isAlert&&sendNotification) sendNotification(text,"alert");
    setIsAlert(false);
  };

  if(view==="chat"&&active) return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:"calc(64px + env(safe-area-inset-bottom,0px))",display:"flex",flexDirection:"column",background:C.bg,zIndex:50}}>
      <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"calc(12px + var(--safe-top)) 16px 12px",display:"flex",alignItems:"center",gap:12,flexShrink:0}}>
        <button onClick={()=>{setView("list");setActive(null);setMsgs([]);setShowMembers(false);onClearTarget&&onClearTarget();}} style={{background:C.whiteA,border:"none",borderRadius:"50%",width:32,height:32,cursor:"pointer",color:C.white,fontSize:18}}>{"<"}</button>
        <div style={{width:38,height:38,borderRadius:"50%",background:C.whiteA,display:"flex",alignItems:"center",justifyContent:"center",fontSize:13,fontWeight:700,color:C.white,flexShrink:0}}>{active.avatar||"?"}</div>
        <div style={{flex:1}}>
          <div style={{fontWeight:700,fontSize:14,color:C.white}}>{active.name}</div>
          {isGroupChat(active)
            ?<button onClick={()=>setShowMembers(v=>!v)} aria-expanded={showMembers} style={{background:"none",border:"none",padding:0,fontSize:11,color:C.muted,cursor:"pointer",textAlign:"left"}}>{groupMembersLabel(groupMemberCount(active))+" · "+(showMembers?"Ocultar":"Ver")}</button>
            :<div style={{fontSize:11,color:C.muted}}>En línea</div>}
        </div>
      </div>
      {isGroupChat(active)&&showMembers&&(
        <div style={{background:C.white,borderBottom:"1px solid "+C.border,padding:"10px 16px",maxHeight:220,overflowY:"auto",flexShrink:0}}>
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:6}}>
            <div style={{fontSize:13,fontWeight:700,color:C.mutedDark}}>{"INTEGRANTES ("+groupMemberCount(active)+")"}</div>
            <button onClick={()=>setShowMembers(false)} aria-label="Cerrar integrantes" style={{background:C.blueL,border:"none",borderRadius:"50%",width:28,height:28,cursor:"pointer",color:C.mutedDark,fontSize:14,display:"flex",alignItems:"center",justifyContent:"center"}}>✕</button>
          </div>
          {groupMemberNames(active,students).map(m=>(
            <div key={m.key} style={{display:"flex",alignItems:"center",gap:10,padding:"6px 0",borderBottom:"1px solid "+C.border}}>
              <div style={{width:32,height:32,borderRadius:"50%",background:m.available?"linear-gradient(135deg,"+C.blue2+","+C.blue3+")":C.border,display:"flex",alignItems:"center",justifyContent:"center",fontSize:11,fontWeight:700,color:m.available?C.white:C.mutedDark,flexShrink:0}}>{m.avatar}</div>
              <div style={{fontSize:14,fontWeight:m.available?600:400,color:m.available?C.text:C.mutedDark,fontStyle:m.available?"normal":"italic"}}>{m.name}</div>
            </div>
          ))}
        </div>
      )}
      <div style={{flex:1,overflowY:"auto",padding:"16px",display:"flex",flexDirection:"column",gap:10,paddingBottom:80}}>
        {loading&&<div style={{textAlign:"center",color:C.mutedDark,padding:20}}>Cargando...</div>}
        {msgs.map((m,i)=>(
          <div key={m.id||i} style={{display:"flex",justifyContent:m.from_coach?"flex-end":"flex-start"}}>
            <div style={{maxWidth:"75%"}}>
              {m.is_alert&&m.from_coach&&<div style={{fontSize:10,color:"#E65100",fontWeight:700,marginBottom:2}}>📢 ALERTA</div>}
              <div style={{padding:"10px 14px",fontSize:14,borderRadius:m.from_coach?"18px 18px 4px 18px":"18px 18px 18px 4px",background:m.from_coach?m.is_alert?"#fdf3e2":"linear-gradient(135deg,"+C.blue2+","+C.blue3+")":C.white,color:m.from_coach?m.is_alert?"#5D3A00":C.white:C.text,border:m.is_alert?"1px solid #F5C842":"none"}}>
                {m.text}
                <div style={{fontSize:10,opacity:.7,marginTop:4,textAlign:"right"}}>{new Date(m.created_at).toLocaleTimeString("es",{hour:"2-digit",minute:"2-digit"})}</div>
              </div>
            </div>
          </div>
        ))}
      </div>
      {isGroupChat(active)
        ?<div style={{padding:"12px 16px",background:C.white,borderTop:"1px solid "+C.border,flexShrink:0,paddingBottom:"calc(12px + env(safe-area-inset-bottom,0px))"}}>
          <div role="status" style={{background:C.blueL,borderRadius:10,padding:"10px 12px",fontSize:13,color:C.mutedDark,fontWeight:600,textAlign:"center"}}>{GROUP_SEND_UNAVAILABLE_TEXT}</div>
        </div>
        :<div style={{padding:"8px 16px",background:C.white,borderTop:"1px solid "+C.border,flexShrink:0,paddingBottom:"calc(8px + env(safe-area-inset-bottom,0px))"}}>
        {isAlert&&<div style={{background:"#FFF3E0",borderRadius:8,padding:"6px 12px",marginBottom:6,fontSize:12,color:"#E65100",fontWeight:600}}>📢 Esto se enviará como alerta al alumno</div>}
        <div style={{display:"flex",gap:8,alignItems:"center"}}>
          <button onClick={()=>setIsAlert(v=>!v)} style={{background:isAlert?"#FF8F00":C.blueL,border:"none",borderRadius:"50%",width:36,height:36,cursor:"pointer",flexShrink:0,display:"flex",alignItems:"center",justifyContent:"center",fontSize:16}}>📢</button>
          <input value={msg} onChange={e=>setMsg(e.target.value)} onKeyDown={e=>e.key==="Enter"&&send()} placeholder={isAlert?"Escribí la alerta...":"Escribe un mensaje..."} style={{flex:1,padding:"10px 16px",borderRadius:24,border:"1.5px solid "+(isAlert?"#FF8F00":C.border),fontSize:14,background:C.bg,color:C.text,outline:"none"}}/>
          <button onClick={send} style={{background:isAlert?"linear-gradient(135deg,#FF8F00,#FFA726)":"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",border:"none",borderRadius:"50%",width:44,height:44,cursor:"pointer",color:C.white,fontSize:18,flexShrink:0}}>➤</button>
        </div>
      </div>}
    </div>
  );

  if(showCreate) return <CreateGroupScreen students={students} onClose={()=>setShowCreate(false)} onCreate={(g)=>{
    // Shown only once saved: the list is exactly what this coach's key holds (groups change only here).
    const next=[g,...groups];
    if(!saveChatGroups(localStorage,userId,next)) return false;
    setGroups(next);setShowCreate(false);return true;
  }}/>;

  // Sort students — unread first, then by most recent message
  const sortedStudents=[...students].sort((a,b)=>{
    const ua=unreadChats[String(a.id)]||0, ub=unreadChats[String(b.id)]||0;
    if(ua!==ub) return ub-ua;
    const ta=lastMsgTime[a.id]||"", tb=lastMsgTime[b.id]||"";
    return tb.localeCompare(ta);
  });
  return (
    <div style={{flex:1,overflowY:"auto",background:C.bg}}>
      <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"16px 16px 24px"}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between"}}>
          <div style={{fontSize:18,fontWeight:800,color:C.white}}>Mensajes</div>
          <button onClick={()=>setShowCreate(true)} style={{padding:"7px 14px",borderRadius:20,border:"none",background:"linear-gradient(135deg,"+C.green+",#66BB6A)",color:C.white,fontSize:12,cursor:"pointer",fontWeight:700}}>+ Crear grupo</button>
        </div>
      </div>
      <div style={{padding:"12px 12px 80px"}}>
        {/* Groups */}
        {groups.map(g=>(
          <div key={g.id} onClick={()=>{setActive({...g});setView("chat");}} style={{background:C.white,borderRadius:14,padding:"12px 14px",marginBottom:8,display:"flex",alignItems:"center",gap:12,cursor:"pointer",boxShadow:"0 2px 8px rgba(44,94,247,0.06)",border:"1.5px solid transparent"}}>
            <div style={{width:44,height:44,borderRadius:"50%",background:"linear-gradient(135deg,"+C.green+",#66BB6A)",display:"flex",alignItems:"center",justifyContent:"center",fontSize:13,fontWeight:700,color:C.white,flexShrink:0}}>{g.avatar||"G"}</div>
            <div style={{flex:1,textAlign:"left"}}>
              <div style={{fontWeight:700,fontSize:14,color:C.text,textAlign:"left"}}>{g.name}</div>
              <div style={{fontSize:12,color:C.mutedDark,marginTop:2,textAlign:"left"}}>{(g.members||[]).length} miembros</div>
            </div>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={C.mutedDark} strokeWidth="2" style={{flexShrink:0}}><polyline points="9 18 15 12 9 6"/></svg>
          </div>
        ))}
        {/* Individual students */}
        {sortedStudents.length===0&&groups.length===0&&<div style={{textAlign:"center",padding:"40px 0",color:C.mutedDark}}>No hay alumnos aún</div>}
        {sortedStudents.map(s=>{
          const unread=unreadChats[String(s.id)]||0;
          return (
            <div key={s.id} onClick={()=>{setActive(s);setView("chat");}} style={{background:C.white,borderRadius:14,padding:"12px 14px",marginBottom:8,display:"flex",alignItems:"center",gap:12,cursor:"pointer",boxShadow:unread?"0 2px 12px rgba(255,71,87,0.15)":"0 2px 8px rgba(44,94,247,0.06)",border:unread?"1.5px solid #FF4757":"1.5px solid transparent"}}>
              <div style={{width:44,height:44,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:15,fontWeight:700,color:C.white,flexShrink:0}}>{s.avatar||"?"}</div>
              <div style={{flex:1,textAlign:"left"}}>
                <div style={{fontWeight:700,fontSize:14,color:C.text,textAlign:"left"}}>{s.name}</div>
                <div style={{fontSize:12,color:unread?"#FF4757":C.mutedDark,marginTop:2,textAlign:"left",fontWeight:unread?600:400}}>{unread?"Nuevo mensaje":"Toca para chatear"}</div>
              </div>
              {unread>0
                ?<div style={{background:"#FF4757",borderRadius:"50%",minWidth:24,height:24,fontSize:12,fontWeight:800,color:"#fff",display:"flex",alignItems:"center",justifyContent:"center",padding:"0 4px",flexShrink:0}}>{unread>9?"9+":unread}</div>
                :<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={C.mutedDark} strokeWidth="2" style={{flexShrink:0}}><polyline points="9 18 15 12 9 6"/></svg>
              }
            </div>
          );
        })}
      </div>
    </div>
  );
}

// "Separar clases fusionadas": shown in Detalles de Pagos when two classes of a student ended on ONE date (a fused
// reprogramming chain). Preview first (before/after of every chain, attendance evidence, freed dates); nothing is
// written until the coach confirms, and the App re-validates the exact preview right before the single write.
const FUSED_ATTENDANCE_TEXT={none:"sin asistencia registrada",present:"Presente (registrada)",ausente_dada:"Ausente-Dada (registrada)",ausente_reprog:"Ausente-No Dada (registrada)",unmarked:"registro sin este alumno"};
function FusedRepairNotice({ studentId, fusedRepair }) {
  const [open,setOpen]=useState(false);
  const [busy,setBusy]=useState(false);
  const [done,setDone]=useState(null);
  if(done) return (
    <div role="status" style={{background:"#E8F5E9",border:"1px solid #A5D6A7",borderRadius:12,padding:"10px 12px",marginBottom:10,fontSize:12,color:"#2E7D32",fontWeight:600}}>
      Clases separadas. Si el alumno tuvo clase el {shortDate(done.sharedStep)} y todavía no está registrada, registrá la asistencia desde la Agenda.
    </div>
  );
  const found=fusedRepair&&fusedRepair.find(studentId);
  if(!found) return null;
  const p=found.plan;
  const box={background:"#FFF3E0",border:"1px solid #FFCC80",borderRadius:12,padding:"10px 12px",marginBottom:10,fontSize:12,color:"#E65100"};
  if(!p.ok) return <div role="alert" style={box}><b>Hay clases unidas en una misma fecha.</b> {fusedMessage(p.reason,p)}</div>;
  const mine=(slot)=>slot.holders.filter(h=>h.studentId===studentId).map(h=>h.classNumber).join(", ")||slot.holders.map(h=>h.classNumber).join(", ");
  const others=new Set([...p.keep.holders,...p.move.holders].map(h=>h.studentId).filter(id=>id!==studentId)).size;
  const path=(xs)=>xs.map(shortDate).join(" → ");
  const ev=(p.evidence||[]).find(e=>e.studentId===studentId);
  const att=(list,date)=>(list||[]).filter(a=>a.studentId===studentId).map(a=>shortDate(date)+": "+(FUSED_ATTENDANCE_TEXT[a.status]||a.status))[0];
  const confirm=async()=>{
    if(busy) return;
    setBusy(true);
    try{
      const r=await fusedRepair.run({seriesId:found.seriesId,expectedBefore:p.before,expectedAfter:p.after});
      if(r&&r.status==="completed"){ setOpen(false); setDone({sharedStep:p.sharedStep}); }
      else alert(fusedMessage(r&&r.reason,r));
    } finally { setBusy(false); }
  };
  return (
    <div style={box}>
      <div style={{fontWeight:700,marginBottom:6}}>⚠️ Las clases {mine(p.keep)} y {mine(p.move)} quedaron unidas en el {shortDate(p.terminal)}.</div>
      <button onClick={()=>setOpen(true)} style={{width:"100%",padding:"10px",borderRadius:10,border:"none",background:"linear-gradient(135deg,#E65100,#FF8F00)",color:"#fff",fontSize:13,fontWeight:800,cursor:"pointer"}}>Separar clases fusionadas</button>
      {open&&(
        <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.5)",zIndex:1000,display:"flex",alignItems:"center",justifyContent:"center",padding:"0 16px"}} onClick={()=>!busy&&setOpen(false)}>
          <div style={{background:"#fff",borderRadius:20,padding:"18px 18px 20px",width:"100%",maxWidth:460,maxHeight:"85vh",overflowY:"auto",color:"#0D1B4B"}} onClick={e=>e.stopPropagation()}>
            <div style={{fontWeight:900,fontSize:18,marginBottom:4}}>Separar clases fusionadas</div>
            <div style={{fontSize:12,color:"#6B7BAD",marginBottom:12}}>Revisá el antes y el después. No se guarda nada hasta que confirmes.</div>
            {[["Clase "+mine(p.keep),p.keep],["Clase "+mine(p.move),p.move]].map(([label,slot])=>(
              <div key={slot.origin} style={{border:"1px solid #DDE3F0",borderRadius:12,padding:"10px 12px",marginBottom:8,fontSize:13}}>
                <div style={{fontWeight:800,marginBottom:4}}>{label}</div>
                <div><span style={{color:"#6B7BAD"}}>Antes: </span>{path(slot.pathBefore)}</div>
                <div><span style={{color:"#2E7D32",fontWeight:700}}>Después: </span>{path(slot.pathAfter)}</div>
              </div>
            ))}
            <div style={{fontSize:12,background:"#F5F7FF",borderRadius:10,padding:"8px 10px",margin:"10px 0"}}>
              <div style={{fontWeight:700,marginBottom:2}}>Asistencia (no se modifica)</div>
              <div>{att(p.attendance.terminal,p.terminal)}</div>
              <div>{att(p.attendance.sharedStep,p.sharedStep)}</div>
              {ev&&<div style={{marginTop:4}}>Clases con asistencia registrada: {ev.attendedBefore} → {ev.attendedAfter} de {ev.total}.</div>}
              {ev&&ev.attendedAfter<ev.total&&<div style={{marginTop:2,color:"#E65100"}}>No se marca ninguna asistencia automáticamente: si tuvo clase el {shortDate(p.sharedStep)}, registrala desde la Agenda después de separar.</div>}
            </div>
            {p.freedDates.length>0&&<div style={{fontSize:12,marginBottom:6}}>Quedan libres: {p.freedDates.map(shortDate).join(", ")}.</div>}
            {others>0&&<div style={{fontSize:12,marginBottom:6}}>También cambia para {others} alumno{others>1?"s":""} más de esta clase.</div>}
            <div style={{fontSize:12,color:"#6B7BAD",marginBottom:14}}>No cambian los pagos, los montos, las fechas del combo ni la asistencia guardada. La reparación queda registrada en la clase.</div>
            <button disabled={busy} onClick={confirm} style={{width:"100%",padding:"13px",borderRadius:12,border:"none",background:busy?"#ccc":"linear-gradient(135deg,#1565C0,#1976D2)",color:"#fff",fontSize:14,fontWeight:800,cursor:busy?"default":"pointer",marginBottom:8}}>{busy?"Guardando…":"Confirmar separación"}</button>
            <button disabled={busy} onClick={()=>setOpen(false)} style={{width:"100%",padding:"12px",borderRadius:12,border:"1.5px solid #DDE3F0",background:"#fff",color:"#6B7BAD",fontSize:14,fontWeight:700,cursor:"pointer"}}>Cancelar</button>
          </div>
        </div>
      )}
    </div>
  );
}

function PagoModal({s, combo, newClasses, setNewClasses, newAmount, setNewAmount, newDate, setNewDate, onClose, onUpdate, classes=[], addIncome, packages=[], sendNotification, isStudentActiveNow, mensualCombo=null, onRecordMensualPayment, onSaveMensualAmount, onVoidMensualPayment, expenses=[], releaseRenewal, fusedRepair}) {
  // Re-checked in handleGoToReview/handleConfirm below — the actual enforcement points — against
  // the freshest known student state, so a payment modal opened before a concurrent inactivation
  // (another device) can never be confirmed afterwards from stale state.
  const becameInactive=isStudentActiveNow&&!isStudentActiveNow(s.id);
  const [showRecordatorioPago,setShowRecordatorioPago]=useState(false);
  // The mensual obligation the card showed (PaymentCard's displayedModernMensual), captured ONCE when
  // the modal opens — handleConfirm pays exactly this one (App.handleRecordMensualPayment re-resolves
  // it against the latest state and refuses if it's gone or changed), never a "first mensual" pick.
  const [mensualTarget]=useState(()=>mensualComboIdentity(mensualCombo));
  const hasClassObligation=getVisibleClassEntitlements(s,classes).some(({combo:c})=>c.total>0||c.packType==="combo"||c.packType==="individual");
  const hasMensualObligation=getAllMensualEntitlements(s).length>0;
  // Detalles de Pagos (modern mensual): the month selector offers only present/future months and
  // still-open operations (buildDetallesMonthOptions); it opens on the current month when offered.
  const initialPayMonth=(()=>{
    const cur=TODAY_DATE.slice(0,7);
    if(!mensualCombo) return cur;
    const opts=buildDetallesMonthOptions(mensualCombo,s,expenses);
    return opts.includes(cur)?cur:(opts[0]||cur);
  })();
  const [pagoTipo,setPagoTipo]=useState(()=>{
    // Both kinds of obligation: the coach chooses explicitly (selector below) — never auto-picked
    // just because another combo exists.
    if(hasClassObligation&&hasMensualObligation) return null;
    if(hasClassObligation) return "clases";
    if(hasMensualObligation) return "mensual";
    if(combo?.total>0) return "clases";
    if(combo?.packType==="individual"||combo?.packType==="combo") return "clases";
    return "mensual";
  });
  const [payMethod,setPayMethod]=useState("efectivo");
  const [step,setStep]=useState("form");
  const TODAY=TODAY_DATE;
  // Class payments start at 0 so the coach explicitly enters the amount; a mensual month pre-fills
  // its vigente amount (getMontoVigente). A manual edit not saved yet (amountTouched) is kept while the
  // coach navigates months — never silently replaced by another month's vigente amount.
  const [localClasses,setLocalClasses]=useState(0);
  const [localAmount,setLocalAmount]=useState(()=>pagoTipo==="mensual"&&mensualCombo?getMontoVigente(mensualCombo,initialPayMonth):0);
  const [amountTouched,setAmountTouched]=useState(false);
  // Pending current/future month in Detalles: the coach says explicitly whether this is a payment
  // ("pay") or only a new amount ("save"). Starts at "pay" and goes back to it on every month change —
  // only a pre-selection: nothing is written until the bottom button is confirmed. Never touches
  // amount/date/method.
  const [payIntent,setPayIntent]=useState("pay");
  const [savedNotice,setSavedNotice]=useState(null);
  const [voidError,setVoidError]=useState("");
  const voidBusyRef=useRef(false);
  const [localDate,setLocalDate]=useState(newDate||combo?.payDate||combo?.date||"");
  const [localPayDate,setLocalPayDate]=useState(TODAY_DATE);
  const [localPayMonth,setLocalPayMonth]=useState(initialPayMonth);
  // One confirmation → at most one write: set right before handleConfirm writes, cleared only when the
  // write was refused, so a second click can never register the payment twice.
  const confirmingRef=useRef(false);
  const changePayMonth=(mes)=>{
    setLocalPayMonth(mes);
    setSavedNotice(null);
    setPayIntent("pay");
    if(mensualCombo&&!amountTouched) setLocalAmount(getMontoVigente(mensualCombo,mes));
  };
  const editAmount=(v)=>{
    setLocalAmount(v);
    setAmountTouched(true);
    setSavedNotice(null);
  };
  const choosePagoTipo=(tipo)=>{
    setPagoTipo(tipo);
    setLocalClasses(0);
    setAmountTouched(false);
    setPayIntent("pay");
    setLocalAmount(tipo==="mensual"&&mensualCombo?getMontoVigente(mensualCombo,localPayMonth):0);
  };
  const mensualPaymentPayload=()=>({studentId:s.id,target:mensualTarget,mes:localPayMonth||TODAY_DATE.slice(0,7),fechaPago:localPayDate||TODAY_DATE,monto:parseInt(localAmount)||0,method:payMethod});
  // Detalles de Pagos by month — only for the modern mensual obligation shown on the card; classes and
  // the legacy mensual creation path keep their existing form untouched.
  const isModernMensualFlow=pagoTipo==="mensual"&&!!mensualTarget&&!!mensualCombo;
  const detallesMonths=isModernMensualFlow?buildDetallesMonthOptions(mensualCombo,s,expenses):[];
  const detallesMonth=isModernMensualFlow?resolveDetallesMonth(mensualCombo,localPayMonth,s,expenses):null;
  // Pending month: the save/pay choice exists only where an amount can be saved (current or future
  // month — same condition as "Guardar monto"); a past pending month shows the payment form directly.
  // In payment mode, an earlier unpaid month is shown inline via the SAME helper guardMensualPayment
  // uses; the dryRun and the App handler remain the actual enforcement.
  const detallesPending=!!detallesMonth&&detallesMonth.kind==="pendiente";
  const detallesShowIntent=detallesPending&&localPayMonth>=TODAY_DATE.slice(0,7);
  const detallesPayMode=detallesPending&&(!detallesShowIntent||payIntent==="pay");
  const detallesSkippedMonth=detallesPayMode?firstUnpaidMonthBefore(mensualCombo,localPayMonth):null;
  const handleSaveMensualAmountClick=()=>{
    if(becameInactive){alert("Este alumno fue marcado como inactivo. Cerrá y volvé a intentar.");return;}
    if(!(parseInt(localAmount)>=0)){alert("Ingresá el monto.");return;}
    if(!onSaveMensualAmount){alert(mensualPaymentMessage(null));return;}
    const res=onSaveMensualAmount({studentId:s.id,target:mensualTarget,mes:localPayMonth,monto:parseInt(localAmount)||0});
    if(res?.status!=="ok"){alert(mensualPaymentMessage(res?.reason));return;}
    setAmountTouched(false);
    setSavedNotice({mes:localPayMonth,monto:parseInt(localAmount)||0});
  };
  // "Anular Pago" / "Completar anulación" — exclusively here (Historial is read-only). The App handler
  // re-resolves against the latest state and enforces the void window; this screen only confirms.
  const handleVoidFromDetalles=()=>{
    if(voidBusyRef.current||!detallesMonth||!detallesMonth.row) return;
    if(!onVoidMensualPayment){setVoidError(voidMensualMessage(null));return;}
    voidBusyRef.current=true;
    const row=detallesMonth.row;
    const result=onVoidMensualPayment({studentId:s.id,mensualidadId:row.id,mes:row.mes,expectedPagoLinkId:row.pagoLinkId||null});
    voidBusyRef.current=false;
    if(result&&(result.status==="ok"||result.status==="already-complete")){
      setVoidError("");
      setStep("form");
      setPayIntent("pay");
      if(!amountTouched) setLocalAmount(getMontoVigente(mensualCombo,row.mes));
      return;
    }
    setVoidError(voidMensualMessage(result?.reason));
  };

  const iSp={width:"100%",padding:"11px 14px",borderRadius:12,border:"none",fontSize:14,boxSizing:"border-box",background:C.blueL,color:"#1A237E",outline:"none"};
  const payMethodLabel={"efectivo":"💵 Efectivo","transferencia":"🏦 Transferencia","tarjeta":"💳 Tarjeta"};

  const myClasses=classes.filter(c=>c.students&&c.students.includes(s.id));
  const classDays=myClasses.length>0?myClasses[0].days:[];
  const classTime=myClasses.length>0?myClasses[0].time:"";
  const classCourt=myClasses.length>0?myClasses[0].court:"";
  // classDowSetFrom filters through normalizeValidClassDays first — guaranteed either genuinely
  // empty or containing only real 0-6 day numbers, never a false-non-empty Set{undefined} that
  // would make every while loop below scan forever without ever matching a real date.
  const classDowSet=classDowSetFrom(classDays);
  // True only when this student's own class has no day a date generator can ever match. Paying
  // classes that already exist never generates dates, so this blocks a class-based payment only
  // when there is nothing real to pay (classPaymentLimits below); mensual payments don't need a
  // weekly calendar at all, so they're never blocked by this.
  const classHasNoCalendar=myClasses.length>0&&!hasValidClassDays(classDays);

  const attendedDates=new Set();
  classes.forEach(cls=>{
    if(!cls.students||!cls.students.includes(s.id)) return;
    (cls.attendanceLog||[]).forEach(e=>{if(e.present&&e.present.includes(s.id)) attendedDates.add(e.date);});
  });

  const allCombos=s.combos||[];
  const paidCoveredDates=new Set();
  allCombos.forEach(c=>{
    if(!c.paid||!c.total) return;
    // No valid calendar — never invent "every day is a class day" (that WAS this loop's fallback);
    // a combo with no matchable weekday simply covers no projected dates, same as buildRenewalDates
    // treating an empty/invalid dowSet as no-calendar rather than match-anything.
    if(classDowSet.size===0) return;
    const startD=new Date((c.date||"2026-01-01")+"T12:00:00");
    let cur=new Date(startD); let count=0;
    // Bounded exactly like buildRenewalDates: with at least one valid weekday, c.total matches are
    // always found within c.total*7 days — the +7 slack is defensive, never load-bearing.
    for(let scanned=0;count<c.total&&scanned<=c.total*7+7;scanned++){
      if(classDowSet.has(cur.getDay())){
        const ds=cur.getFullYear()+"-"+String(cur.getMonth()+1).padStart(2,"0")+"-"+String(cur.getDate()).padStart(2,"0");
        paidCoveredDates.add(ds); count++;
      }
      cur.setDate(cur.getDate()+1);
    }
  });

  const moraDates=[...attendedDates].filter(d=>!paidCoveredDates.has(d)).sort();
  const lastCombo=allCombos.length>0?allCombos[allCombos.length-1]:null;
  // Where the mensual banner/día de cobro read from: the obligation being paid when there is one
  // (never just "the student's last combo", which may be a class combo); legacy keeps lastCombo.
  const mensualInfoCombo=mensualCombo||lastCombo;
  const totalPaid=lastCombo?.total||0;
  const totalUsed=lastCombo?effectiveComboUsed({combo:lastCombo,studentId:s.id,classes}):0; // = lastCombo.used without due notices
  // moraCount only applies when the last combo was paid and exceeded
  // If unpaid, there's no mora — just unpaid classes
  const moraCount=lastCombo?.paid?Math.max(0,totalUsed-totalPaid):0;
  const newTotal=pagoTipo==="clases"?(parseInt(localClasses)||0):0;
  const newRealizadas=moraCount;
  const newRestantes=newTotal-newRealizadas;
  const newIsExceeded=newRestantes<0;
  const newIsWarning=newRestantes>=0&&newRestantes<=2&&newTotal>0;

  const mNShort=["Ene","Feb","Mar","Abr","May","Jun","Jul","Ago","Sep","Oct","Nov","Dic"];
  const wDFull=["Domingo","Lunes","Martes","Miércoles","Jueves","Viernes","Sábado"];

  const formatDate=(ds)=>{
    const d=new Date(ds+"T12:00:00");
    return wDFull[d.getDay()]+" "+d.getDate()+" "+mNShort[d.getMonth()];
  };


  // Build dates from ALL active combos (individual + regular combos)
  const buildAllDates=()=>{
    const result=[];
    // Same visibility rule PaymentCard.hasClases uses — a completed-but-not-archived
    // combo stays here as history, an individual drops once paid+realized.
    const activeCombos=getVisibleClassEntitlements(s, classes);
    if(activeCombos.length===0) return result;
    activeCombos.forEach(({combo:c,sourceComboIndex})=>{
      const effectiveTotal=c.total||1;
      const paidCount=c.paidCount!==undefined?c.paidCount:(c.paid?effectiveTotal:0);
      // Get dates: from stored dates array, or from matching class dates, or generate
      let dates=[];
      if(c.dates&&c.dates.length>0){
        dates=[...c.dates];
      } else if(c.date){
        const matchingCls=myClasses.find(cls=>cls.date===c.date);
        dates=[matchingCls?matchingCls.date:c.date];
      }
      // Dynamic extension for paused dates - visual only, never modifies combo.dates
      const _pi=dates.map(d=>{const cl=slotCardOn(myClasses,c,d);return{date:d,paused:!!(cl&&(cl.paused||cl.cancelType==="paused"))};});
      const _pCount=_pi.filter(x=>x.paused).length;
      const _npCount=_pi.filter(x=>!x.paused).length;
      // Same terminal-aware interpretation and paid-status assignment getAccountCounters
      // uses (shared helpers) — list and counters agree; pause never removes a payment.
      // Its own isGiven rule below is NOT the shared one (stage 1 keeps it as it was; see BUG-AGENDA-05 notes).
      const reader=createSlotReader({classes:myClasses,combo:c,studentId:s.id,allClasses:classes});
      const slotFor=reader.status;
      const paymentAt=resolveSlotPayments(dates,c,paidCount,slotFor);
      // Show all dates in the combo, no dynamic extension needed
      // The ResumeModal already adds the replacement dates to combo.dates
      dates.forEach((ds,i)=>{
        const classOnDate=reader.cardFor(ds);
        const slot=slotFor(ds);
        const {isCancelled,isReprogWithDate,isReprogNoDate,isPaused}=slot;
        const isAnyCancelled=isCancelled||isReprogWithDate||isReprogNoDate;
        const {isPaid:isPaidDate,displayPaid:displayPaidDate}=paymentAt(i);
        // Safe class deletion: an unpaid slot of a deleted date is neither listed nor payable (it is never debt).
        if(slot.isDeleted&&!isPaidDate) return;
        // Stage 2.0: attendance of this slot's own class on that date only.
        const slotCls=slotClassId(myClasses,c,ds);
        const rd=slotCls!==undefined?readAttendance({classes:myClasses,classId:slotCls,date:ds,studentId:s.id}):null;
        const attEntry=rd?rd.entry:myClasses.flatMap(cls=>cls.attendanceLog||[]).find(e=>e.date===ds);
        // Stage 2.1: an advance notice reads like that attendance only once the class has happened; before, the row
        // says the student gave notice (noticeLabel).
        const fromNotice=!!(rd&&rd.source==="notice");
        const noticeDue=fromNotice&&isClassDone(ds,classOnDate?.timeEnd);
        const wasAusenteDada=rd?((rd.source==="attendance"||noticeDue)&&rd.state==="ausente_dada"):(attEntry?(attEntry.ausente_dada||[]).includes(s.id):false);
        const wasAusenteReprog=rd?((rd.source==="attendance"||noticeDue)&&rd.state==="ausente_reprog"):(attEntry?(attEntry.ausente_reprog||[]).includes(s.id):false);
        const wasPresent=rd?(rd.source==="attendance"&&rd.state==="present"):(attEntry?(attEntry.present||[]).includes(s.id):false);
        const wasAbsent=rd?(rd.source==="attendance"&&rd.state==="unmarked"):(attEntry?(!wasPresent&&!wasAusenteDada&&!wasAusenteReprog):false);
        const noticeLabel=fromNotice&&!noticeDue?(rd.state==="ausente_reprog"?"📣 Avisó: No dada":"📣 Avisó: Dada"):null;
        // A definitively-cancelled Combo slot is billed and consumed like a given one —
        // isGiven=true (its row still shows "Cancelada", not "Realizada": the leftLabel
        // below checks isCancelled before isGiven). Individual is NOT extended (not a
        // normal Individual flow) — stays isGiven=false, matching getAccountCounters.
        // Stage 1d: a slot moved for this student is given only by explicit attendance at its destination (shared reader).
        const isGiven=slot.studentMoves?reader.isGiven(ds):isPaused?false:isCancelled?(c.packType==="combo"):isReprogWithDate?true:isReprogNoDate?false:wasAusenteReprog?false:attEntry?(wasPresent||wasAusenteDada):isClassDone(ds,classOnDate?.timeEnd);
        let status;
        if(isPaidDate){status=isGiven?"dada":"adar";}
        else{status=isGiven?"dada_unpaid":"pendiente";}
        result.push({date:ds,status,comboId:c.id,sourceComboIndex,sourceClassId:c.sourceClassId,packType:c.packType||"combo",isGiven,wasPresent,wasAbsent,wasAusenteDada,wasAusenteReprog,isCancelled,isReprogWithDate,isReprogNoDate,isPaused,isCompensated:slot.isCompensated,displayPaid:displayPaidDate,rescheduledTo:slot.rescheduledTo||null,terminalDate:slot.terminalDate,reschedulePath:slot.reschedulePath,terminalStatus:slot.terminalStatus,historyRows:buildSlotHistoryRows(slot,displayPaidDate,isGiven,myClasses,s.id,classOnDate?.timeEnd),noticeLabel});
      });
    });
    // Dedup by (sourceComboIndex + date), NOT date alone — two distinct obligations
    // (a Combo class and an Individual class, or two Individuals) can legitimately
    // share a date and must both survive; this only collapses a genuine duplicate
    // date within the SAME obligation's own dates[] array.
    const seen=new Set();
    const deduped=result.filter(r=>{
      const key=r.sourceComboIndex+"|"+r.date;
      if(seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return deduped.sort((a,b)=>a.date.localeCompare(b.date));
  };

  const allDates=buildAllDates();
  // Single source of truth for the stepper: pending, payable rows across ALL
  // obligations (Combo + Individual), chronologically ordered (allDates already is).
  // payableRows.slice(0,qty) is used identically by the row-level preview below and
  // by handleConfirm's write — never two separate selections. Mensual never appears
  // here (allDates/buildAllDates already excludes it structurally). The 4 account
  // counters (No pagadas/Pagadas/Realizadas/Restantes) are NEVER derived from this —
  // those come exclusively from getAccountCounters(s,classes).
  //
  // INVARIANT (do not break): the stepper pays strictly by calendar date, never by
  // packType/comboId/sourceComboIndex/array position, and never Combo-before-Individual.
  // .filter() below must be the ONLY operation applied to allDates before slicing —
  // it preserves allDates' chronological order verbatim; do not insert a resort here.
  // Ties on the same date keep whatever order buildAllDates already produced (stable
  // sort) — never dedupe/merge same-date rows from different obligations, since date
  // is not identity (two Individuals, or a Combo + an Individual, can share a date and
  // must both survive as separate rows). Grouping by resolved obligation happens only
  // AFTER this chronological selection is fixed (see handleConfirm below), purely to
  // decide which combo each already-chosen row writes into.
  const payableRows=allDates.filter(d=>(d.status==="pendiente"||d.status==="dada_unpaid")&&!d.isCancelled&&!d.isPaused);
  // Presentation only. Nothing left to pay (the same rows the stepper and handleConfirm use) → the
  // classes screen is read-only: no stepper/amount/date/method/Confirmar. "Paquete de clases" as the
  // subtitle only when at least one combo is visible (same source and packType default as buildAllDates).
  const clasesConsultMode=pagoTipo==="clases"&&payableRows.length===0;
  // Stepper cap and the no-calendar block for paying EXISTING rows: a class without weekly days
  // never blocks paying real pending classes (it only matters when generating new dates).
  const classPayment=classPaymentLimits({payableCount:payableRows.length,classHasNoCalendar});
  const clasesHasCombo=pagoTipo==="clases"&&getVisibleClassEntitlements(s,classes).some(({combo:c})=>(c.packType||"combo")==="combo");

  // For new combo projection (mora + future)
  const buildProjectedDates=(qty)=>{
    const dates=[];
    // No valid weekday to scan for — an explicit empty result, never a loop that scans hoping to
    // find a match (that never comes) and never a "match every day" invented calendar. The UI
    // surfaces classPayment.blockedByNoCalendar separately when there is nothing real to pay.
    if(classDowSet.size===0) return dates;
    if(moraCount>0){
      const allCovered=[...paidCoveredDates].sort();
      const lastPaid=allCovered.length>0?allCovered[allCovered.length-1]:TODAY;
      let cur=new Date(lastPaid+"T12:00:00");
      cur.setDate(cur.getDate()+1);
      let added=0;
      // Bounded like buildRenewalDates — with a real weekday every match lands within 7 days.
      for(let scanned=0;added<moraCount&&scanned<=moraCount*7+7;scanned++){
        const ds=cur.getFullYear()+"-"+String(cur.getMonth()+1).padStart(2,"0")+"-"+String(cur.getDate()).padStart(2,"0");
        if(classDowSet.has(cur.getDay())){
          dates.push({date:ds,mora:added>=qty,wasMora:added<qty});
          added++;
        }
        cur.setDate(cur.getDate()+1);
      }
    }
    const extraNeeded=Math.max(0,qty-moraCount);
    if(extraNeeded>0){
      const lastDone=dates.length>0?dates[dates.length-1].date:([...paidCoveredDates].sort().slice(-1)[0]||TODAY);
      let cur=new Date(lastDone+"T12:00:00");
      cur.setDate(cur.getDate()+1);
      let added=0;
      for(let scanned=0;added<extraNeeded&&scanned<=extraNeeded*7+7;scanned++){
        const ds=cur.getFullYear()+"-"+String(cur.getMonth()+1).padStart(2,"0")+"-"+String(cur.getDate()).padStart(2,"0");
        if(classDowSet.has(cur.getDay())){
          dates.push({date:ds,mora:false,wasMora:false});
          added++;
        }
        cur.setDate(cur.getDate()+1);
      }
    }
    return dates;
  };

  const projDates=buildProjectedDates(parseInt(localClasses)||0);

  const handleGoToReview=()=>{
    if(becameInactive){alert("Este alumno fue marcado como inactivo. Cerrá y volvé a intentar.");return;}
    if(!pagoTipo){alert("Elegí qué vas a pagar: Clases o Mensualidad.");return;}
    if(pagoTipo==="clases"&&classPayment.blockedByNoCalendar){alert(NO_CALENDAR_PAGO_MESSAGE);return;}
    if(pagoTipo==="clases"&&(!localClasses||parseInt(localClasses)<=0)){
      alert("Ingresá la cantidad de clases usando el stepper ◀ ▶");return;
    }
    if(pagoTipo==="clases"&&!isPayableClassQuantity(parseInt(localClasses)||0,payableRows.length)){
      alert("La cantidad supera las clases pendientes. Cerrá y volvé a intentar.");return;
    }
    if(isModernMensualFlow?!(parseInt(localAmount)>=0):(!localAmount||parseInt(localAmount)<=0)){
      alert("Ingresá el monto del pago.");return;
    }
    // Same guard the write runs, read-only here — an already-paid or half-voided period is refused
    // before the review, not only at confirm.
    if(pagoTipo==="mensual"&&mensualTarget&&onRecordMensualPayment){
      const check=onRecordMensualPayment(mensualPaymentPayload(),{dryRun:true});
      if(check?.status!=="ok"){alert(mensualPaymentMessage(check?.reason,check));return;}
    }
    setStep("review");
  };

  const handleConfirm=()=>{
    // Re-checked here too — the handler is the enforcement point, never just the button/step gate
    // above; a payload reaching this function some other way (stale state, a direct call) is
    // refused the same way, before touching updatedCombos/onUpdate/addIncome.
    if(confirmingRef.current) return;
    if(becameInactive){alert("Este alumno fue marcado como inactivo. Cerrá y volvé a intentar.");return;}
    if(!pagoTipo){alert("Elegí qué vas a pagar: Clases o Mensualidad.");return;}
    if(pagoTipo==="clases"&&classPayment.blockedByNoCalendar){alert(NO_CALENDAR_PAGO_MESSAGE);return;}
    if(pagoTipo==="clases"&&(!localClasses||parseInt(localClasses)<=0)){alert("Ingresá la cantidad de clases.");return;}
    if(pagoTipo==="clases"&&!isPayableClassQuantity(parseInt(localClasses)||0,payableRows.length)){alert("La cantidad supera las clases pendientes. Cerrá y volvé a intentar.");return;}
    if(isModernMensualFlow?!(parseInt(localAmount)>=0):(!localAmount||parseInt(localAmount)<=0)){alert("Ingresá el monto.");return;}
    const qty=parseInt(localClasses)||0;
    let updatedCombos=[...s.combos];
    // Set below, only for pagoTipo==="mensual" — the id shared by the mensualidad and its income row,
    // read again at the addIncome call further down. Declared here (not inside the mensual branch) so
    // it's still in scope there.
    let pagoLinkId=null;

    if(pagoTipo==="clases"&&qty>0){
      // Multi-obligation write: exactly the same rows the preview showed as "about
      // to be paid" (payableRows.slice(0,qty)) — never combo?.id / getCombo(s) as
      // the sole target. Resolve ALL rows first, before touching any state; if a
      // single row can't be resolved unambiguously, abort entirely (no onUpdate,
      // no addIncome) rather than guess or write a partial result.
      const selectedRows=payableRows.slice(0,qty);
      const groups=new Map(); // resolved s.combos index -> its selected rows
      for(const row of selectedRows){
        const idx=resolveComboIndex(s.combos,row);
        if(idx<0){
          alert("No se pudo identificar una de las clases seleccionadas de forma segura. No se registró ningún pago.");
          return;
        }
        if(!groups.has(idx)) groups.set(idx,[]);
        groups.get(idx).push(row);
      }
      const myClsForCombo=classes.filter(cl=>(cl.students||[]).includes(s.id));
      updatedCombos=updatedCombos.map((c,i)=>{
        if(!groups.has(i)||!c.total||c.total===null) return c;
        const rows=groups.get(i);
        const canPay=rows.length;
        const prevPaid=c.paidCount!==undefined?c.paidCount:(c.paid?c.total:0);
        const newPaidCount=prevPaid+canPay;
        const fullyPaid=newPaidCount>=c.total;
        // Count given dates excluding paused — attendance-derived, independent of
        // which dates were just paid.
        // BUG-COMBO-01: a reprogrammed slot is judged on its destination (getSlotFulfillmentDate), never on its
        // original date; a pending reprogramming has no destination yet and never counts.
        const givenCount=(c.dates||[]).filter(d=>{
          const clsD=slotCardOn(myClsForCombo,c,d); // stage 2.0: this combo's own class on that date
          if(clsD&&(clsD.paused||clsD.cancelType==="paused")) return false;
          const fulfillment=getSlotFulfillmentDate(d,clsD&&clsD.cancelled,clsD&&clsD.cancelType,clsD&&clsD.rescheduledTo);
          // Stage 2.1: a slot read through an advance notice follows the notice rule (Dada once the class happened,
          // No dada never); every other slot keeps this date rule.
          const rn=fulfillment&&c.sourceClassId!==undefined?readAttendance({classes:myClsForCombo,classId:c.sourceClassId,date:fulfillment,studentId:s.id}):null;
          if(rn&&rn.source==="notice") return givenByReading(rn,fulfillment,(clsD&&clsD.timeEnd)||"23:59");
          return !!fulfillment&&fulfillment<=TODAY_DATE;
        }).length;
        const paymentDates=rows.map(r=>r.date);
        const newPayment={id:Date.now(),qty:canPay,amount:Math.round((parseInt(localAmount)||0)*(canPay/qty)),method:payMethod,date:localPayDate||TODAY,dates:paymentDates};
        return {...c,paid:fullyPaid,paidCount:newPaidCount,used:Math.max(c.used||0,givenCount),payments:[...(c.payments||[]),newPayment]};
      });
    } else {
      // Mensual with a modern obligation on the card: paid ONLY through App.handleRecordMensualPayment,
      // against the exact combo captured when this modal opened (mensualTarget) — it re-validates the
      // combo and the period's paid/void state on the latest students/expenses and writes the
      // mensualidad + its income itself (one shared pagoLinkId), or refuses with zero writes.
      if(mensualTarget){
        if(!onRecordMensualPayment){alert(mensualPaymentMessage(null));return;}
        confirmingRef.current=true;
        const res=onRecordMensualPayment(mensualPaymentPayload());
        if(res?.status!=="ok"){confirmingRef.current=false;alert(mensualPaymentMessage(res?.reason,res));return;}
        setStep("success");
        setTimeout(()=>onClose(),2200);
        return;
      }
      // No modern mensual obligation shown on the card: create a new mensual combo (legacy support).
      // isModernMensual, never a bare cobroDia check — a legacy combo that has since gained a
      // configurable cobroDia (EditClassScreen) but still has no mensualidades[] must still land
      // here, never be silently upgraded to modern by a payment made through Cobros. If a modern one
      // exists after all, the card and this modal disagree — refuse rather than create a second one.
      if(updatedCombos.some(c=>isModernMensual(c))){alert(mensualPaymentMessage("changed"));return;}
      // One id shared by the mensualidad and its income row below — the explicit, unambiguous link
      // "Anular pago" resolves by. Generated once per confirm, never re-derived from amount/date.
      pagoLinkId=crypto.randomUUID();
      const cobroDia=parseInt(localDate?.split("-")[2])||new Date().getDate();
      const payMonth=localPayMonth||TODAY_DATE.slice(0,7);
      updatedCombos.push({id:s.combos.length+1,total:null,packType:"mensual",used:0,date:localDate||TODAY_DATE,amount:parseInt(localAmount)||0,currency:"PYG",cobroDia,graciaDias:5,mensualidades:[{id:"M-"+payMonth,mes:payMonth,estado:"pagado",fechaVencimiento:localDate||TODAY_DATE,fechaPago:localPayDate||TODAY_DATE,monto:parseInt(localAmount)||0,method:payMethod,pagoLinkId}]});
    }

    confirmingRef.current=true;
    onUpdate({...s,combos:updatedCombos});
    if(addIncome&&parseInt(localAmount)>0){
      const qty=parseInt(localClasses)||0;
      const pm=localPayMonth||TODAY_DATE.slice(0,7);
      const detail=pagoTipo==="mensual"?"Mensualidad "+mensualPeriodLabel(pm):(qty===1?"1 clase":qty+" clases");
      addIncome(parseInt(localAmount), localPayDate||TODAY, s.name, detail, pagoTipo==="mensual"?{pagoLinkId,mes:pm,method:payMethod}:undefined);
    }
    setStep("success");
    // If all classes given (closed cycle), close faster
    const allGiven=updatedCombos[updatedCombos.length-1]?.used>=updatedCombos[updatedCombos.length-1]?.total;
    setTimeout(()=>onClose(), allGiven?1500:2200);
  };

  if(step==="success") {
    const updatedCombos=s.combos||[];
    const lastC=updatedCombos[updatedCombos.length-1];
    const isComplete=lastC&&lastC.packType!=="individual"&&(lastC.paidCount||0)>=(lastC.total||1)&&(lastC.used||0)>=(lastC.total||1)&&lastC.total>0;
    return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.55)",zIndex:999,display:"flex",alignItems:"center",justifyContent:"center"}}>
      <div style={{background:"#fff",borderRadius:24,padding:"40px 32px",textAlign:"center",width:"80%",maxWidth:320}}>
        <div style={{width:72,height:72,borderRadius:"50%",background:"linear-gradient(135deg,#52C048,#65CE5A)",display:"flex",alignItems:"center",justifyContent:"center",margin:"0 auto 16px"}}>
          <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
        </div>
        <div style={{fontSize:20,fontWeight:900,color:"#1A237E",marginBottom:6}}>¡Pago registrado!</div>
        <div style={{fontSize:14,color:"#5C7A9F",marginBottom:isComplete?20:0}}>{s.name}</div>
        {isComplete&&(
          <button onClick={()=>{
            if(renewThroughRelease(releaseRenewal,s.id,onClose)) return;
            const clsDays=myClasses.length>0?myClasses[0].days:[];
            // classDowSetFrom, not a raw DAY_MAP lookup — an unrecognized day name here would
            // otherwise produce a non-empty Set{undefined} that buildRenewalDates' own
            // dowSet.size===0 no-calendar check can never catch (the same root-cause bug already
            // fixed at every other date generator in this file).
            const dowSet=classDowSetFrom(clsDays);
            const renewal=buildRenewalDates({combo:lastC,dcCandidates:getComboDcCandidates(myClasses,lastC),dowSet,fallbackDate:TODAY});
            if(!renewal.ok){alert(renewalBlockedMessage(renewal.reason));return;}
            const newDates=renewal.dates;
            const newCombo={id:updatedCombos.length+1,total:lastC.total,packType:lastC.packType||"combo",used:0,paid:false,paidCount:0,date:newDates[0]||TODAY,amount:lastC.amount,dates:newDates,payments:[]};
            onUpdate({...s,combos:[...updatedCombos,newCombo]});
            onClose();
          }} style={{width:"100%",padding:"13px",borderRadius:12,border:"none",background:"linear-gradient(135deg,#1565C0,#1976D2)",color:"#fff",fontSize:14,cursor:"pointer",fontWeight:800}}>
            🔄 Renovar Combo
          </button>
        )}
      </div>
    </div>
    );
  }

  // "Anular Pago" / "Completar anulación" confirm — same copy the Historial sheet used before it
  // became read-only; shows exactly what will be undone.
  if(step==="void"&&isModernMensualFlow&&detallesMonth&&detallesMonth.row){
    const dm=detallesMonth;
    const isRecovery=dm.kind==="incompleta";
    const st=dm.btn&&dm.btn.state;
    const subtitle=st==="needs-student-update"
      ?"El ingreso fue anulado, pero falta actualizar la mensualidad. Volvé a intentar para completar la operación."
      :st==="needs-expense-update"
      ?"La mensualidad ya está en Pendiente, pero falta anular el ingreso. Volvé a intentar para completar la operación."
      :"La mensualidad vuelve a Pendiente y el ingreso queda anulado en Finanzas.";
    const amount=dm.row.montoRegistrado!==undefined?dm.row.montoRegistrado:dm.row.monto;
    return (
      <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.55)",zIndex:999,display:"flex",alignItems:"flex-end"}}>
        <div style={{background:C.white,borderRadius:"24px 24px 0 0",padding:"24px 20px 32px",width:"100%",boxSizing:"border-box"}}>
          <div style={{fontWeight:900,fontSize:18,color:C.text,marginBottom:6}}>{isRecovery?"¿Completar esta anulación?":"¿Anular este pago?"}</div>
          <div style={{fontSize:13,color:C.mutedDark,marginBottom:18}}>{subtitle}</div>
          <div style={{background:C.blueL,borderRadius:12,padding:14,marginBottom:voidError?12:20}}>
            {[
              {l:"Alumno",v:s.name},
              {l:"Período",v:"Mensualidad "+mensualPeriodLabel(dm.mes)},
              {l:"Monto",v:fmtMoneyShort(amount)},
              {l:"Forma de pago",v:payMethodLabel[dm.row.method]||"💵 Efectivo"},
            ].map(f=>(
              <div key={f.l} style={{display:"flex",justifyContent:"space-between",padding:"5px 0"}}>
                <span style={{fontSize:12,color:C.mutedDark,fontWeight:600}}>{f.l}</span>
                <span style={{fontSize:13,color:C.text,fontWeight:700}}>{f.v}</span>
              </div>
            ))}
          </div>
          {voidError&&(
            <div style={{background:"#FFEBEE",color:"#C62828",fontSize:12,fontWeight:600,padding:"10px 12px",borderRadius:10,marginBottom:16}}>{voidError}</div>
          )}
          <div style={{display:"flex",gap:10}}>
            <button onClick={()=>{setVoidError("");setStep("form");}} style={{flex:1,padding:"14px",borderRadius:14,border:"1.5px solid "+C.border,background:C.white,cursor:"pointer",fontSize:14,color:C.mutedDark,fontWeight:700}}>Cancelar</button>
            <button onClick={handleVoidFromDetalles} style={{flex:1,padding:"14px",borderRadius:14,border:"none",background:"linear-gradient(135deg,#C62828,#E53935)",color:"#fff",cursor:"pointer",fontSize:14,fontWeight:800}}>{isRecovery?"Completar anulación":"Confirmar anulación"}</button>
          </div>
        </div>
      </div>
    );
  }

  if(step==="review"){
    const qty=parseInt(localClasses)||0;
    const startDateLabel=localDate?formatDate(localDate):(projDates.length>0?formatDate(projDates[0].date):"—");
    return (
      <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.55)",zIndex:999,display:"flex",alignItems:"flex-end"}}>
        <div style={{background:"#FFFFFF",borderRadius:"24px 24px 0 0",width:"100%",maxHeight:"92%",overflowY:"auto",boxSizing:"border-box",padding:"24px 20px 32px"}}>
          <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:20}}>
            <button onClick={()=>setStep("form")} style={{background:C.blueL,border:"none",borderRadius:"50%",width:32,height:32,cursor:"pointer",color:C.blue2,fontSize:18,display:"flex",alignItems:"center",justifyContent:"center"}}>{"‹"}</button>
            <div style={{fontWeight:900,fontSize:18,color:"#1A237E"}}>Resumen del pago</div>
          </div>
          {becameInactive&&<div role="alert" aria-live="polite" style={{background:"#FFF3E0",borderRadius:10,padding:"10px 14px",marginBottom:16,fontSize:12,fontWeight:700,color:"#E65100"}}>Este alumno fue marcado como inactivo. Cerrá y volvé a intentar.</div>}
          <div style={{background:C.blueL,borderRadius:16,padding:"16px",marginBottom:16}}>
            <div style={{fontSize:16,fontWeight:800,color:"#1A237E",marginBottom:10}}>{s.name}</div>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
              {(pagoTipo==="mensual"?[
                // Mensual: the period and the REAL payment date the write will store — never
                // combo.date/localDate, which is only the combo's own start date.
                {l:"Clase",v:mensualInfoCombo&&mensualInfoCombo.sourceClassId!==undefined?resolveComboClassName(mensualInfoCombo,classes):([...new Set(myClasses.map(c=>c.title))].join(", ")||"—")},
                {l:"Mes correspondiente",v:mensualPeriodLabel(localPayMonth||TODAY_DATE.slice(0,7))},
                {l:"Fecha de pago",v:formatDateDDMMYYYY(localPayDate||TODAY_DATE)},
                {l:"Monto",v:fmtMoney(localAmount)},
                {l:"Forma de pago",v:payMethodLabel[payMethod]},
              ]:[
                {l:"Plan",v:"📦 "+qty+" clases"},
                {l:"Monto",v:fmtMoney(localAmount)},
                {l:"Forma de pago",v:payMethodLabel[payMethod]},
                {l:"Fecha de pago",v:startDateLabel},
              ]).map(f=>(
                <div key={f.l}>
                  <div style={{fontSize:10,fontWeight:700,color:"#5C7A9F",marginBottom:2}}>{f.l.toUpperCase()}</div>
                  <div style={{fontSize:13,fontWeight:700,color:"#1A237E"}}>{f.v}</div>
                </div>
              ))}
            </div>
          </div>
          <button onClick={handleConfirm} disabled={parseInt(localClasses)===0&&pagoTipo==="clases"} style={{width:"100%",padding:"16px",borderRadius:14,border:"none",background:(parseInt(localClasses)===0&&pagoTipo==="clases")?"#ccc":"linear-gradient(135deg,#52C048,#65CE5A)",color:"#fff",fontSize:15,cursor:(parseInt(localClasses)===0&&pagoTipo==="clases")?"not-allowed":"pointer",fontWeight:900,opacity:(parseInt(localClasses)===0&&pagoTipo==="clases")?0.5:1}}>
            ✓ Confirmar pago
          </button>
        </div>
      </div>
    );
  }

  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.55)",zIndex:999,display:"flex",alignItems:"flex-end"}}>
      <div style={{background:"#FFFFFF",borderRadius:"24px 24px 0 0",width:"100%",maxHeight:"94%",display:"flex",flexDirection:"column",overflow:"hidden",boxSizing:"border-box"}}>
      <div style={{flex:1,overflowY:"auto",minHeight:0,boxSizing:"border-box"}}>
        <div style={{padding:"20px 20px 16px"}}>
          <div style={{display:"flex",alignItems:"center",gap:14,marginBottom:16,paddingBottom:14,borderBottom:"1px solid "+C.border}}>
            {s.photo
              ?<img src={s.photo} style={{width:52,height:52,borderRadius:"50%",objectFit:"cover",flexShrink:0}}/>
              :<div style={{width:52,height:52,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:17,fontWeight:800,color:"#fff",flexShrink:0}}>{s.avatar}</div>
            }
            <div style={{flex:1,textAlign:"left",minWidth:0}}>
              <div style={{fontWeight:900,fontSize:22,color:"#1A237E",lineHeight:1.1,textAlign:"left",overflowWrap:"anywhere"}}>{s.name}</div>
              <div style={{fontSize:12,color:"#5C7A9F",marginTop:3,textAlign:"left"}}>{clasesHasCombo?"Paquete de clases":"Detalles de Pagos"}</div>
            </div>
          </div>


          {/* Due date banner for mensual */}
          {pagoTipo==="mensual"&&mensualInfoCombo&&(mensualInfoCombo.cobroDia||mensualInfoCombo.date)&&(
            <div style={{background:mensualInfoCombo.cobroDia?"#E8F5E9":C.blueL,borderRadius:12,padding:"11px 16px",marginBottom:16,textAlign:"center"}}>
              <span style={{fontSize:14,fontWeight:700,color:mensualInfoCombo.cobroDia?"#2E7D32":C.blue2}}>
                {"📅 Día de cobro: "+( mensualInfoCombo.cobroDia||new Date(mensualInfoCombo.date+"T12:00:00").getDate() )+" de cada mes"}
              </span>
              {mensualInfoCombo.graciaDias&&<div style={{fontSize:11,color:C.mutedDark,marginTop:4}}>Período de gracia: {mensualInfoCombo.graciaDias} días</div>}
              {(()=>{
                if(!mensualInfoCombo.cobroDia) return null;
                const est=getMensualEstado(mensualInfoCombo);
                const moraM=est.mensualidades.filter(m=>m.estado==="mora");
                if(moraM.length>0){
                  const oldest=moraM[0];
                  const venc=new Date(oldest.fechaVencimiento+"T12:00:00");
                  const hoy=new Date(TODAY_DATE+"T12:00:00");
                  const diasV=Math.floor((hoy-venc)/(1000*60*60*24));
                  const MESES_N=["Enero","Febrero","Marzo","Abril","Mayo","Junio","Julio","Agosto","Septiembre","Octubre","Noviembre","Diciembre"];
                  const moraNames=moraM.map(m=>{const [,mm]=m.mes.split("-");return MESES_N[parseInt(mm)-1];});
                  return <div style={{fontSize:12,color:"#C62828",fontWeight:700,marginTop:4}}>⚠️ {diasV} días vencidos (Del mes de {moraNames.join(", ")})</div>;
                }
                return null;
              })()}
            </div>
          )}

          {/* Estado de cuenta - 4 column summary. Base numbers still come exclusively
              from getAccountCounters(s,classes) — same source PaymentCard's card uses,
              never a parallel calculation. No pagadas/Pagadas get a live stepper
              preview: exactly qty of the currently-pending rows (payableRows — the
              same rows handleConfirm will write, chronological, Combo+Individual
              mixed indiscriminately) are about to flip from unpaid to paid. This
              ∓qty/±qty delta is provably exact, not an optimistic guess — payableRows
              excludes cancelled/paused rows exactly like noPagadas/pagadas do, so
              shifting qty of them always moves the two counts by exactly that qty;
              confirming with this same qty reproduces this preview exactly. Realizadas
              and Restantes never move here — paying doesn't retroactively change what
              was already given, and Restantes is derived from Realizadas (Combo-only),
              not from paid state. Targeting/writing in handleConfirm is untouched by
              this — purely a display concern. */}
          {pagoTipo==="clases"&&allDates.length>0&&(()=>{
            // A completed combo still listed here (closed, not archived) is counted when nothing is open (never in Cobros).
            const {noPagadas,pagadas,realizadas,restantes,pausadas,totalEntitlementCombo,realizadasCombo}=getAccountCounters(s,classes,{closedVisibleFallback:true});
            // Same combo progress as the Cobros card (real noPagadas, not the stepper preview); combo only — and, as before,
            // never for a completed combo counted through the fallback above (no open combo).
            const showProgress=totalEntitlementCombo>0&&getCountedClassEntitlements(s,classes).length>0;
            const previewQty=Math.min(parseInt(localClasses)||0, payableRows.length);
            const previewNoPagadas=Math.max(0, noPagadas-previewQty);
            const previewPagadas=pagadas+previewQty;
            const cols=[
              previewNoPagadas>0&&{n:previewNoPagadas,label:"No pagadas",color:"#C62828",bg:"#FFEBEE"},
              {n:previewPagadas,label:"Pagadas",color:"#2E7D32",bg:"#EDFBEC"},
              {n:realizadas,label:"Realizadas",color:"#616161",bg:"#F5F5F5"},
              {n:restantes,label:"Restantes",color:C.blue2,bg:C.blueL},
            ].filter(Boolean);
            return (
              <>
                <div style={{display:"grid",gridTemplateColumns:"repeat("+cols.length+",1fr)",gap:6,marginBottom:(showProgress||pausadas>0)?8:16}}>
                  {cols.map((col,i)=>(
                    <div key={i} style={{background:col.bg,borderRadius:12,padding:"10px 4px",textAlign:"center"}}>
                      <div style={{fontSize:24,fontWeight:900,color:col.color,lineHeight:1}}>{col.n}</div>
                      <div style={{fontSize:9,fontWeight:700,color:col.color,marginTop:3,lineHeight:1.2}}>{col.label}</div>
                    </div>
                  ))}
                </div>
                {showProgress&&(
                  <div style={{marginBottom:pausadas>0?8:16}}>
                    <ComboProgressBar realizadasCombo={realizadasCombo} totalEntitlementCombo={totalEntitlementCombo} noPagadas={noPagadas}/>
                  </div>
                )}
                {pausadas>0&&(
                  <div style={{display:"grid",gridTemplateColumns:"1fr",gap:6,marginBottom:16}}>
                    <div style={{background:"#FFF3E0",borderRadius:12,padding:"8px 4px",textAlign:"center"}}>
                      <div style={{fontSize:20,fontWeight:900,color:"#E65100",lineHeight:1}}>{pausadas}</div>
                      <div style={{fontSize:9,fontWeight:700,color:"#E65100",marginTop:3,lineHeight:1.2}}>Pausada</div>
                    </div>
                  </div>
                )}
              </>
            );
          })()}

          {/* Enviar recordatorio — not in the modern mensual or classes screens (the card keeps its own) */}
          {!isModernMensualFlow&&pagoTipo!=="clases"&&<div style={{marginBottom:16}}>
            <button onClick={()=>setShowRecordatorioPago(true)} style={{width:"100%",padding:"10px",borderRadius:10,border:"1.5px solid #65CE5A",background:C.white,color:"#2E7D32",fontSize:12,cursor:"pointer",fontWeight:700,display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#2E7D32" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 01-3.46 0"/></svg>
              Enviar Recordatorio
            </button>
          </div>}

          {/* Obligation selector — only when the student has BOTH class and mensual obligations */}
          {hasClassObligation&&hasMensualObligation&&(
            <div style={{marginBottom:16}}>
              <div style={{fontSize:12,fontWeight:700,color:"#1565C0",marginBottom:6}}>¿Qué vas a pagar?</div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
                {[["clases","📦 Clases"],["mensual","📅 Mensualidad"]].map(([v,l])=>(
                  <button key={v} onClick={()=>choosePagoTipo(v)} aria-pressed={pagoTipo===v} style={{padding:"11px",borderRadius:12,border:"none",background:pagoTipo===v?"linear-gradient(135deg,#1565C0,#1976D2)":C.blueL,color:pagoTipo===v?"#fff":C.blue2,fontSize:13,cursor:"pointer",fontWeight:800}}>{l}</button>
                ))}
              </div>
            </div>
          )}

          {/* Fields */}
          {becameInactive&&<div role="alert" aria-live="polite" style={{background:"#FFF3E0",borderRadius:10,padding:"10px 14px",marginBottom:10,fontSize:12,fontWeight:700,color:"#E65100"}}>Este alumno fue marcado como inactivo. Cerrá y volvé a intentar.</div>}
          {pagoTipo==="clases"&&classPayment.blockedByNoCalendar&&!clasesConsultMode&&(
            <div style={{gridColumn:"1/-1",background:"#FFF3E0",borderRadius:10,padding:"10px 14px",marginBottom:10,fontSize:12,fontWeight:700,color:"#E65100"}}>
              {NO_CALENDAR_PAGO_MESSAGE}
            </div>
          )}
          {isModernMensualFlow&&detallesMonth&&(()=>{
            const cur=TODAY_DATE.slice(0,7);
            const dm=detallesMonth;
            const isPaidView=dm.kind!=="pendiente";
            const row=dm.row;
            const linkedIncome=row&&row.pagoLinkId?(expenses||[]).find(e=>e.pagoLinkId===row.pagoLinkId):null;
            const shownAmount=isPaidView?(row.montoRegistrado!==undefined?row.montoRegistrado:row.monto):null;
            const shownDate=isPaidView?(row.fechaPago||(linkedIncome&&linkedIncome.date)||""):"";
            const lbl={fontSize:12,fontWeight:700,color:C.mutedDark,marginBottom:6};
            const readOnly={...iSp,display:"flex",alignItems:"center",minHeight:42};
            return (
              <div style={{marginBottom:16,textAlign:"left"}}>
                <div style={{fontSize:20,fontWeight:900,color:"#1A237E",marginBottom:14}}>Detalle de Pago</div>
                <div style={lbl}>Mes</div>
                <select value={localPayMonth} onChange={e=>changePayMonth(e.target.value)} style={{...iSp,cursor:"pointer",marginBottom:14}}>
                  {detallesMonths.map(mes=>{
                    const st=mes===dm.mes?dm:resolveDetallesMonth(mensualCombo,mes,s,expenses);
                    const tag=st.kind==="pagado"?" · Pagado":st.kind==="incompleta"?" · Anulación incompleta":mes<cur?" · Vencido":"";
                    return <option key={mes} value={mes}>{mensualPeriodLabel(mes)+tag}</option>;
                  })}
                </select>
                <div style={lbl}>Monto</div>
                {isPaidView
                  ?<div style={{...readOnly,marginBottom:14}}>{formatNum(shownAmount,getCUR())}</div>
                  :<div style={{marginBottom:14}}><MoneyInput value={parseInt(localAmount)||0} onChange={editAmount} placeholder="0" showZero style={iSp}/></div>}
                {detallesShowIntent&&(
                  <div style={{marginBottom:14}}>
                    <div style={lbl}>¿Querés registrar el pago ahora?</div>
                    {/* Segmented control: one light track, the selected option in dark navy. */}
                    <div role="group" aria-label="¿Querés registrar el pago ahora?" style={{display:"flex",gap:4,padding:4,borderRadius:12,background:C.blueL}}>
                      {[["pay","Sí, registrar pago"],["save","No, solo definir monto"]].map(([v,l])=>(
                        <button key={v} onClick={()=>setPayIntent(v)} aria-pressed={payIntent===v} style={{flex:1,minWidth:0,padding:"11px 6px",borderRadius:10,border:"none",background:payIntent===v?"#1A237E":"transparent",color:payIntent===v?"#fff":"#1A237E",fontSize:13,lineHeight:1.2,cursor:"pointer",fontWeight:800}}>{l}</button>
                      ))}
                    </div>
                  </div>
                )}
                {/* Why "Registrar pago" is disabled — right under the choice, visible without scrolling. */}
                {detallesSkippedMonth&&(
                  <div role="alert" aria-live="polite" style={{background:"#FFF3E0",borderRadius:10,padding:"10px 14px",marginBottom:14,fontSize:12,fontWeight:700,color:"#E65100"}}>{mensualPaymentMessage("skip-month",{mes:detallesSkippedMonth})}</div>
                )}
                {(isPaidView||detallesPayMode)&&<div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:14}}>
                  <div>
                    <div style={lbl}>Fecha de pago</div>
                    {isPaidView
                      ?<div style={readOnly}>{formatDateDDMMYYYY(shownDate)||"—"}</div>
                      :<input type="date" value={localPayDate||TODAY_DATE} onChange={e=>setLocalPayDate(e.target.value)} style={{...iSp,cursor:"pointer"}}/>}
                  </div>
                  <div>
                    <div style={lbl}>Forma de pago</div>
                    {isPaidView
                      ?<div style={readOnly}>{payMethodLabel[row.method]||"💵 Efectivo"}</div>
                      :<select value={payMethod} onChange={e=>setPayMethod(e.target.value)} style={{...iSp,cursor:"pointer"}}>
                        <option value="efectivo">💵 Efectivo</option>
                        <option value="transferencia">🏦 Transferencia</option>
                        <option value="tarjeta">💳 Tarjeta</option>
                      </select>}
                  </div>
                </div>}
                {!isPaidView&&savedNotice&&savedNotice.mes===localPayMonth&&(
                  <div role="status" style={{background:"#E8F5E9",borderRadius:10,padding:"10px 14px",marginTop:10,fontSize:12,fontWeight:700,color:"#2E7D32"}}>
                    {"Monto guardado: desde "+mensualPeriodLabel(savedNotice.mes)+" el monto vigente es "+fmtMoney(savedNotice.monto)+". "+mensualPeriodLabel(savedNotice.mes)+" sigue pendiente."}
                  </div>
                )}
                {dm.kind==="pagado"&&(
                  <div style={{background:"#E8F5E9",borderRadius:12,padding:"14px",textAlign:"center",border:"1.5px solid #66BB6A"}}>
                    <div style={{fontSize:22,fontWeight:900,color:"#2E7D32",lineHeight:1}}>✓</div>
                    <div style={{fontSize:14,fontWeight:800,color:"#2E7D32",marginTop:6}}>Monto Pagado</div>
                  </div>
                )}
                {dm.kind==="incompleta"&&(
                  <div style={{background:"#FFF3E0",borderRadius:12,padding:"14px",textAlign:"center",border:"1.5px solid #FFB74D"}}>
                    <div style={{fontSize:14,fontWeight:800,color:"#E65100"}}>⏳ Anulación incompleta</div>
                    <div style={{fontSize:11,color:C.mutedDark,marginTop:4}}>Completá la anulación para dejar este mes pendiente.</div>
                  </div>
                )}
                {isPaidView&&dm.btn&&!dm.btn.enabled&&dm.btn.reason&&(
                  <div style={{fontSize:11,color:C.mutedDark,marginTop:8,lineHeight:1.4}}>{voidMensualMessage(dm.btn.reason)}</div>
                )}
                {dm.kind==="pagado"&&!dm.voidWindowOpen&&(
                  <div style={{fontSize:11,color:C.mutedDark,marginTop:8,lineHeight:1.4}}>{voidMensualMessage("void-window-closed")}</div>
                )}
              </div>
            );
          })()}
          {pagoTipo&&!isModernMensualFlow&&!clasesConsultMode&&(<>
          {pagoTipo==="clases"?(<>
            <div style={{fontSize:20,fontWeight:900,color:"#1A237E",marginBottom:14,textAlign:"left"}}>Registrar pago</div>
            <div style={{display:"grid",gridTemplateColumns:"minmax(0,1fr) minmax(0,1fr)",gap:10,marginBottom:10,textAlign:"left"}}>
              <div>
                <div style={{fontSize:12,fontWeight:700,color:"#1565C0",marginBottom:6}}>Clases a pagar</div>
                {(()=>{
                  // Cap = payableRows.length: every currently pending, payable row
                  // across ALL obligations (Combo + Individual), not just one combo.
                  // A class without weekly days does not block paying rows that already exist —
                  // paying them never scans the calendar (see classPaymentLimits).
                  const maxUnpaid=classPayment.maxClasses;
                  return (
                    // One control: − | number | + on a light-blue track, same height as Monto.
                    <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:4,height:48,padding:4,boxSizing:"border-box",background:C.blueL,borderRadius:12}}>
                      <button onClick={()=>setLocalClasses(Math.max(0,(parseInt(localClasses)||0)-1))} aria-label="Restar una clase" style={{width:44,height:40,padding:0,border:"none",borderRadius:10,background:"transparent",color:"#1A237E",fontSize:28,fontWeight:700,lineHeight:1,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>−</button>
                      <div style={{flex:"0 1 60px",minWidth:0,height:40,borderRadius:10,background:"#1A237E",color:"#fff",fontSize:22,fontWeight:800,display:"flex",alignItems:"center",justifyContent:"center"}}>{parseInt(localClasses)||0}</div>
                      <button onClick={()=>setLocalClasses(Math.min(maxUnpaid,(parseInt(localClasses)||0)+1))} disabled={classPayment.blockedByNoCalendar} aria-label="Sumar una clase" style={{width:44,height:40,padding:0,border:"none",borderRadius:10,background:"transparent",color:classPayment.blockedByNoCalendar?"#B0BEC5":"#1A237E",fontSize:28,fontWeight:700,lineHeight:1,cursor:classPayment.blockedByNoCalendar?"not-allowed":"pointer",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>+</button>
                    </div>
                  );
                })()}
              </div>
              <div>
                <div style={{fontSize:12,fontWeight:700,color:"#1565C0",marginBottom:6}}>Monto (₲)</div>
                <MoneyInput value={parseInt(localAmount)||0} onChange={v=>setLocalAmount(v)} placeholder="0" style={{...iSp,height:48}}/>
              </div>
            </div>
          </>):(
            <div style={{marginBottom:10}}>
              <div style={{fontSize:12,fontWeight:700,color:"#1565C0",marginBottom:6}}>Monto (₲)</div>
              <MoneyInput value={parseInt(localAmount)||0} onChange={v=>setLocalAmount(v)} placeholder="0" style={iSp}/>
            </div>
          )}
          <div style={{display:"grid",gridTemplateColumns:"minmax(0,1fr) minmax(0,1fr)",gap:10,marginBottom:16,textAlign:pagoTipo==="clases"?"left":undefined}}>
            {pagoTipo==="mensual"&&mensualInfoCombo?.cobroDia&&(
              <div style={{gridColumn:"1/-1",background:"#E8F5E9",borderRadius:10,padding:"10px 14px"}}>
                <div style={{fontSize:12,fontWeight:700,color:"#2E7D32"}}>📅 Día de cobro: {mensualInfoCombo.cobroDia} de cada mes</div>
              </div>
            )}
            {pagoTipo==="mensual"&&!mensualInfoCombo?.cobroDia&&(
              <div style={{gridColumn:"1/-1"}}>
                <div style={{fontSize:12,fontWeight:700,color:C.blue2,marginBottom:6}}>📅 Fecha de pago</div>
                <input type="date" value={localDate||TODAY_DATE} onChange={e=>setLocalDate(e.target.value)} style={{...iSp,cursor:"pointer",width:"100%",boxSizing:"border-box",borderColor:C.blue2}}/>
              </div>
            )}
            {pagoTipo==="mensual"&&(
              <div style={{gridColumn:"1/-1"}}>
                <div style={{fontSize:12,fontWeight:700,color:C.blue2,marginBottom:6}}>📆 ¿Por qué mes es este pago?</div>
                <select value={localPayMonth||""} onChange={e=>changePayMonth(e.target.value)} style={{...iSp,cursor:"pointer",width:"100%",boxSizing:"border-box"}}>
                  {(()=>{
                    const mN=["Enero","Febrero","Marzo","Abril","Mayo","Junio","Julio","Agosto","Septiembre","Octubre","Noviembre","Diciembre"];
                    const opts=[];
                    const now=new Date();
                    for(let i=-2;i<=2;i++){
                      const d=new Date(now.getFullYear(),now.getMonth()+i,1);
                      const val=d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0");
                      opts.push(<option key={val} value={val}>{mN[d.getMonth()]+" "+d.getFullYear()}</option>);
                    }
                    return opts;
                  })()}
                </select>
              </div>
            )}
            <div>
              <div style={{fontSize:12,fontWeight:700,color:"#1565C0",marginBottom:6}}>{pagoTipo==="mensual"?"Fecha de pago":"Fecha de pago"}</div>
              <input type="date" value={localPayDate||TODAY_DATE} onChange={e=>setLocalPayDate(e.target.value)} style={{...iSp,cursor:"pointer"}}/>
            </div>
            <div>
              <div style={{fontSize:12,fontWeight:700,color:"#1565C0",marginBottom:6}}>Forma de pago</div>
              <select value={payMethod} onChange={e=>setPayMethod(e.target.value)} style={{...iSp,cursor:"pointer"}}>
                <option value="efectivo">💵 Efectivo</option>
                <option value="transferencia">🏦 Transferencia</option>
                <option value="tarjeta">💳 Tarjeta</option>
              </select>
            </div>
          </div>
          </>)}
        </div>


          {pagoTipo==="clases"&&(()=>{
          const hasNew=parseInt(localClasses)>0;
          const activeDates=allDates;
          // Exactly the rows handleConfirm will write to if confirmed now — same
          // list, same slice, no second algorithm.
          const previewQty=parseInt(localClasses)||0;
          const selectedRowKeys=new Set(payableRows.slice(0,previewQty).map(r=>r.sourceComboIndex+"|"+r.date));
          // Group dates by obligation: closed (historical) obligations keep their own
          // group per obligation — preserves "Combo anterior" exactly as before. Every
          // NOT-closed obligation (Combo or Individual alike) collapses into ONE
          // synthetic group so they interleave in a single chronology, per date, instead
          // of fragmenting into separate "Combo actual" blocks. Resolves comboObj via
          // sourceComboIndex (the row's real position in s.combos), never via comboId
          // matching — comboId (s.combos.length+1) can collide after deletions.
          const comboGroups=(()=>{
            const byKey=new Map();
            activeDates.forEach((item,idx)=>{
              const comboObj=allCombos[item.sourceComboIndex];
              const closed=comboObj?isComboClosed(comboObj,myClasses,s.id):false;
              const key=closed?("closed:"+item.sourceComboIndex):"current";
              if(!byKey.has(key)) byKey.set(key,{key,comboId:item.comboId,sourceComboIndex:item.sourceComboIndex,comboObj,entries:[],closed});
              byKey.get(key).entries.push({item,idx});
            });
            const groups=[...byKey.values()];
            const current=groups.filter(g=>!g.closed);
            const completed=groups.filter(g=>g.closed).sort((a,b)=>b.sourceComboIndex-a.sourceComboIndex);
            return [...current,...completed];
          })();
          // Fallback when all combos are fully paid and realized
          if(activeDates.length===0&&!hasNew){
            const totalPaid=allCombos.reduce((sum,c)=>sum+(c.paidCount||0),0);
            const totalClasses=allCombos.reduce((sum,c)=>sum+(c.total||0),0);
            const allComplete=totalPaid>0&&totalPaid>=totalClasses;
            return (
              <div style={{padding:"0 20px 16px",textAlign:"center"}}>
                <div style={{fontSize:11,fontWeight:700,color:"#5C7A9F",letterSpacing:0.5,marginBottom:12}}>FECHAS DE CLASE</div>
                <FusedRepairNotice studentId={s.id} fusedRepair={fusedRepair}/>
                {allComplete?(
                  <div style={{padding:"20px",borderRadius:16,background:"#EDFBEC",border:"1.5px solid #66BB6A"}}>
                    <div style={{fontSize:28}}>✅</div>
                    <div style={{fontSize:15,fontWeight:800,color:"#2E7D32",marginTop:8}}>No hay clases pendientes</div>
                    <div style={{fontSize:12,color:"#4CAF50",marginTop:4}}>{totalPaid} clases pagadas · {totalClasses} realizadas</div>
                  </div>
                ):(
                  <div style={{padding:"20px",borderRadius:16,background:C.blueL,border:"1.5px solid "+C.border}}>
                    <div style={{fontSize:13,color:C.mutedDark}}>No hay clases pendientes</div>
                  </div>
                )}
              </div>
            );
          }
          return (
          <div style={{padding:"0 20px 16px"}}>
            <div style={{fontSize:11,fontWeight:700,color:"#5C7A9F",letterSpacing:0.5,marginBottom:8}}>FECHAS DE CLASE</div>
            <FusedRepairNotice studentId={s.id} fusedRepair={fusedRepair}/>
            {comboGroups.map((group,gi)=>(
              <div key={group.key} style={{marginBottom:gi<comboGroups.length-1?16:0}}>
                {comboGroups.length>1&&(
                  <div style={{fontSize:11,fontWeight:700,color:group.closed?C.mutedDark:C.blue2,marginBottom:6}}>{group.closed?"Combo anterior":"Vigente"}</div>
                )}
                {group.entries.map(({item,idx},localI)=>{
              const isCancelled=item.isCancelled||false;
              const isReprogWithDate=item.isReprogWithDate||false;
              const isReprogNoDate=item.isReprogNoDate||false;
              const isPausedItem=item.isPaused||false;
              const wasAbsent=item.wasAbsent||false;
              const wasAusenteDada=item.wasAusenteDada||false;
              const wasAusenteReprog=item.wasAusenteReprog||false;
              const alreadyPaid=item.status==="adar"||item.status==="dada";
              // Same selection handleConfirm will write — membership in the shared
              // payableRows.slice(0,qty), not a locally-recomputed count.
              const isPaidNow=!isCancelled&&!isPausedItem&&selectedRowKeys.has(item.sourceComboIndex+"|"+item.date);
              const isPaid=alreadyPaid||isPaidNow;
              const isGiven=item.isGiven||item.status==="dada_unpaid"||item.status==="dada";
              let leftBg,leftColor,leftLabel;
              // A slot with a reschedule history reads "Reprogramada" on its own (numbered) row; the
              // terminal state (Pausada, Realizada…) is shown on the last step of its group.
              if((item.historyRows||[]).length>1){leftBg=SLOT_BADGES.reprogrammed.bg;leftColor=SLOT_BADGES.reprogrammed.color;leftLabel="🔄 Reprogramada";}
              else if(isPausedItem){leftBg="#FFF3E0";leftColor="#E65100";leftLabel="⏸ Pausada";}
              else if(isCancelled){leftBg="#FFF0F0";leftColor="#C62828";leftLabel="⛔ Cancelada";}
              else if(isReprogWithDate){leftBg=SLOT_BADGES.reprogrammed.bg;leftColor=SLOT_BADGES.reprogrammed.color;leftLabel="🔄 Reprogramada";}
              else if(isReprogNoDate){leftBg="#E3F2FD";leftColor="#1565C0";leftLabel="🕐 A Reprogramar";}
              else if(item.noticeLabel){const nr=item.noticeLabel.endsWith("No dada");leftBg=nr?"#E8EAF6":"#FFF3E0";leftColor=nr?"#3949AB":"#E65100";leftLabel=item.noticeLabel;}
              else if(wasAusenteReprog){leftBg="#E8EAF6";leftColor="#3949AB";leftLabel="↩ A Reprogramar";}
              else if(wasAusenteDada){leftBg="#FFF3E0";leftColor="#E65100";leftLabel="🚫 Ausente (Dada)";}
              else if(wasAbsent){leftBg="#FFF3E0";leftColor="#E65100";leftLabel="🚫 Ausente";}
              else if(isGiven){leftBg="#E8F5E9";leftColor="#2E7D32";leftLabel="✓ Realizada";}
              else{leftBg="#FFF8E1";leftColor="#F57F17";leftLabel="Programada";}
              const rightBadge=slotPaymentBadge({isPaid:isPaid||!!item.displayPaid,isPaused:isPausedItem},false);
              const rightBg=rightBadge.bg,rightColor=rightBadge.color,rightLabel=rightBadge.label;
              return (
                <SlotGroup showFinalState key={localI} number={localI+1} item={item} fmt={formatDate} paidNow={isPaidNow} borderColor="#E3F2FD" dateColor="#1A237E"
                  dateText={formatDate(item.date)}
                  dateTag={item.packType==="individual"&&<span style={{fontSize:9,fontWeight:700,color:"#6B7BAD",background:"#E8EAF6",borderRadius:6,padding:"2px 6px",marginLeft:6}}>Individual</span>}
                  circle={{size:28,numSize:11,bg:isPausedItem?"#FFF3E0":isCancelled?"#FFF0F0":isReprogWithDate?"#E8F5E9":isReprogNoDate?"#E3F2FD":C.blueL,border:isPausedItem?"#E65100":isCancelled?"#C62828":isReprogWithDate?"#2E7D32":isReprogNoDate?"#1565C0":"#1976D2",color:isPausedItem?"#E65100":isCancelled?"#C62828":isReprogWithDate?"#2E7D32":isReprogNoDate?"#1565C0":C.blue2}}
                  left={{bg:leftBg,color:leftColor,label:leftLabel}} right={{bg:rightBg,color:rightColor,label:rightLabel}}/>
              );
                })}
                {group.closed&&group.comboObj?.packType==="combo"&&group.comboObj.archived!==true&&(
                  <button onClick={()=>{
                    // Targets by sourceComboIndex (the real captured array position),
                    // never by comboId alone — comboId can collide after deletions.
                    const updatedCombos=s.combos.map((c,i)=>i===group.sourceComboIndex?{...c,archived:true}:c);
                    onUpdate({...s,combos:updatedCombos});
                  }} style={{width:"100%",marginTop:8,padding:"10px",borderRadius:10,border:"1px solid "+C.border,background:C.white,color:C.mutedDark,fontSize:12,fontWeight:700,cursor:"pointer"}}>Archivar combo completo</button>
                )}
              </div>
            ))}
          </div>
          );})()}
        </div>

        <div style={{flexShrink:0,padding:"12px 20px calc(20px + env(safe-area-inset-bottom,0px))",display:"flex",gap:10,background:"#FFFFFF"}}>
          <button onClick={onClose} style={{flex:1,padding:"14px",borderRadius:14,border:"1.5px solid rgba(21,101,192,0.12)",background:"#FFFFFF",cursor:"pointer",fontSize:14,color:"#5C7A9F",fontWeight:700}}>Cancelar</button>
          {isModernMensualFlow&&detallesMonth&&detallesMonth.kind!=="pendiente"
            ?((detallesMonth.kind==="incompleta"||detallesMonth.voidWindowOpen)&&detallesMonth.btn&&detallesMonth.btn.enabled&&(
              <button onClick={()=>{setVoidError("");setStep("void");}} style={{flex:2,padding:"14px",borderRadius:14,border:"none",background:"linear-gradient(135deg,#C62828,#E53935)",color:"#fff",cursor:"pointer",fontSize:14,fontWeight:800}}>{detallesMonth.kind==="incompleta"?"Completar anulación":"Anular Pago"}</button>
            ))
            :clasesConsultMode?null
            :(detallesPending&&!detallesPayMode)
            // Save mode: "Guardar monto" takes the primary action's place (same slot/style as Confirmar pago).
            ?<button onClick={handleSaveMensualAmountClick} style={{flex:2,padding:"14px",borderRadius:14,border:"none",background:"linear-gradient(135deg,#52C048,#65CE5A)",color:"#fff",cursor:"pointer",fontSize:14,fontWeight:800}}>Guardar monto</button>
            :<button onClick={pagoTipo==="mensual"?handleGoToReview:handleConfirm} disabled={!!detallesSkippedMonth} style={{flex:2,padding:"14px",borderRadius:14,border:"none",background:!detallesSkippedMonth&&((parseInt(localClasses)>0&&parseInt(localAmount)>0)||(pagoTipo==="mensual"&&(isModernMensualFlow?parseInt(localAmount)>=0:parseInt(localAmount)>0)))?"linear-gradient(135deg,#52C048,#65CE5A)":"#CBD5E0",color:"#fff",cursor:detallesSkippedMonth?"not-allowed":"pointer",fontSize:14,fontWeight:800}}>{detallesShowIntent?"Registrar pago":"✓ Confirmar pago"}</button>}
        </div>
      </div>
      {showRecordatorioPago&&<RecordatorioModal student={s} onClose={()=>setShowRecordatorioPago(false)} sendNotification={sendNotification} getRem={()=>getRem(s,classes)} getCombo={()=>getCombo(s)} isStudentActiveNow={isStudentActiveNow}/>}
    </div>
  );
}

function RecordatorioModal({ student:s, onClose, sendNotification, getRem, getCombo, isStudentActiveNow }) {
  const rem=getRem();
  const combo=getCombo();
  const defaultMsg=combo?.total===null
    ? s.name+", te recordamos que tu pago mensual está pendiente. Por favor regularizá tu situación a la brevedad. Gracias!"
    : s.name+", te recordamos que tenés "+Math.abs(rem||0)+" clase"+(Math.abs(rem||0)!==1?"s":"")+" pendientes de pago. Por favor regularizá tu situación a la brevedad. Gracias!";
  const [msg,setMsg]=useState(defaultMsg);
  // Re-checked here, the actual send handlers — never just this banner/disabled-state — against
  // the freshest known student state, so a reminder opened before a concurrent inactivation can
  // never be sent afterwards from stale state.
  const becameInactive=isStudentActiveNow&&!isStudentActiveNow(s.id);
  const handleWhatsApp=()=>{
    if(becameInactive){alert("Este alumno fue marcado como inactivo. Cerrá y volvé a intentar.");return;}
    const phone=(s.phone||"").replace(/\D/g,"");
    const url=phone
      ? "https://wa.me/"+phone+"?text="+encodeURIComponent(msg)
      : "https://wa.me/?text="+encodeURIComponent(msg);
    window.open(url,"_blank");
  };
  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.5)",zIndex:1099,display:"flex",alignItems:"center",justifyContent:"center",padding:"0 16px"}} onClick={onClose}>
      <div style={{background:C.white,borderRadius:20,padding:20,width:"100%",boxShadow:"0 20px 60px rgba(0,0,0,0.25)"}} onClick={e=>e.stopPropagation()}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:16}}>
          <div style={{fontWeight:800,fontSize:17,color:C.text}}>Enviar Recordatorio</div>
          <button onClick={onClose} style={{background:C.bg,border:"none",borderRadius:"50%",width:30,height:30,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={C.mutedDark} strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>
        <div style={{fontSize:12,color:C.mutedDark,marginBottom:8}}>Podés editar el mensaje antes de enviarlo</div>
        {becameInactive&&<div role="alert" aria-live="polite" style={{fontSize:12,fontWeight:700,color:"#E65100",background:"#FFF3E0",borderRadius:10,padding:"10px 12px",marginBottom:10}}>Este alumno fue marcado como inactivo. Cerrá y volvé a intentar.</div>}
        <textarea value={msg} onChange={e=>setMsg(e.target.value)} rows={5} style={{width:"100%",padding:"12px",borderRadius:12,border:"1.5px solid "+C.border,fontSize:14,color:C.text,outline:"none",resize:"none",boxSizing:"border-box",fontFamily:"inherit",lineHeight:1.5}}/>
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginTop:14}}>
          <button onClick={handleWhatsApp} disabled={becameInactive} style={{padding:"13px",borderRadius:12,border:"none",background:becameInactive?"#B0BEC5":"#25D366",color:"#fff",fontSize:13,cursor:becameInactive?"not-allowed":"pointer",fontWeight:700,display:"flex",alignItems:"center",justifyContent:"center",gap:8}}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="#fff"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/></svg>
            WhatsApp
          </button>
          <button onClick={()=>{if(becameInactive){alert("Este alumno fue marcado como inactivo. Cerrá y volvé a intentar.");return;}sendNotification&&sendNotification({to:s.id,text:msg,type:"alert",from:"coach",time:"Ahora"});onClose();}} disabled={becameInactive} style={{padding:"13px",borderRadius:12,border:"none",background:becameInactive?"#B0BEC5":"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",color:"#fff",fontSize:13,cursor:becameInactive?"not-allowed":"pointer",fontWeight:700,display:"flex",alignItems:"center",justifyContent:"center",gap:8}}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 01-3.46 0"/></svg>
            En la App
          </button>
        </div>
      </div>
    </div>
  );
}

// Combo progress ("Progreso del combo · N de M") — presentation only, shared by PaymentCard and
// PagoModal. Every value comes from getAccountCounters (realizadasCombo/totalEntitlementCombo/noPagadas,
// the REAL noPagadas — never a stepper preview); callers render it only when totalEntitlementCombo>0.
function ComboProgressBar({ realizadasCombo, totalEntitlementCombo, noPagadas }) {
  const paymentBarColor=noPagadas>0?"#C62828":C.green;
  return (
    <>
      <div style={{display:"flex",justifyContent:"space-between",marginBottom:4}}>
        <span style={{fontSize:10,fontWeight:700,color:C.mutedDark}}>Progreso del combo</span>
        <span style={{fontSize:10,fontWeight:600,color:C.mutedDark}}>{realizadasCombo} de {totalEntitlementCombo}</span>
      </div>
      <div style={{height:5,borderRadius:999,background:C.blueL,overflow:"hidden"}}>
        <div style={{height:"100%",width:Math.min(100,(realizadasCombo/totalEntitlementCombo)*100)+"%",borderRadius:999,background:paymentBarColor}}/>
      </div>
    </>
  );
}

function PaymentCard({ student:s, onUpdate, classes, addIncome, packages=[], sendNotification, onAttendance, expenses=[], onVoidMensualPayment, onRecordMensualPayment, onSaveMensualAmount, isStudentActiveNow, releaseRenewal, fusedRepair }) {
  // combo (getCombo) stays as the narrow "does this student have anything assigned
  // at all" pick for the Asignar-paquete/Detalles-de-Pagos toggle and PagoModal's
  // initial stepper seed — never used to decide WHICH box(es) to render below.
  const combo=getCombo(s);
  const [showPago,setShowPago]=useState(false);
  const [showHistory,setShowHistory]=useState(false);
  const [showAtt,setShowAtt]=useState(false);
  const [showAttReport,setShowAttReport]=useState(false);
  const [suspended,setSuspended]=useState(s.suspended||false);
  const toggleSuspended=()=>{
    const newVal=!suspended;
    setSuspended(newVal);
    onUpdate({...s,suspended:newVal});
  };
  // Historial de Pagos selection — the stable key of ONE entry of historyPayments (null = newest).
  const [histKey,setHistKey]=useState(null);
  const [showComprobante,setShowComprobante]=useState(null);
  const [showRecordatorio,setShowRecordatorio]=useState(false);
  const myClassesH=classes.filter(c=>c.students&&c.students.includes(s.id));
  const classDays=myClassesH.length>0?myClassesH[0].days:[];
  const classTime=myClassesH.length>0?myClassesH[0].time:"";
  const classCourt=myClassesH.length>0?myClassesH[0].court:"";
  const [newClasses,setNewClasses]=useState(combo?.total||8);
  const [newAmount,setNewAmount]=useState(combo?.amount||400000);
  const [newDate,setNewDate]=useState("");

  const attLogs=[];
  classes.forEach(cls=>{
    if(!cls.students||!cls.students.includes(s.id)) return;
    // Show classes with explicit attendance
    const logged=(cls.attendanceLog||[]).filter(entry=>
      entry.present&&entry.present.includes(s.id)||
      entry.ausente_dada&&entry.ausente_dada.includes(s.id)
    );
    logged.forEach(entry=>{
      const d=new Date(entry.date+"T12:00:00");
      const isAusenteDada=entry.ausente_dada&&entry.ausente_dada.includes(s.id);
      attLogs.push({date:entry.date,day:entry.day||"",month:MONTHS[d.getMonth()],year:d.getFullYear(),dayNum:d.getDate(),className:cls.title,cid:cls._seriesId||cls.id,time:cls.time,status:isAusenteDada?"ausente_dada":"presente"});
    });
    // Also include past classes with NO attendance record (default = present)
    if(cls.date<TODAY_DATE&&!cls.paused&&cls.cancelType!=="paused"&&!cls.cancelled&&!(cls.attendanceLog||[]).find(e=>e.date===cls.date)){
      const d=new Date(cls.date+"T12:00:00");
      const wD=["Domingo","Lunes","Martes","Miércoles","Jueves","Viernes","Sábado"];
      attLogs.push({date:cls.date,day:wD[d.getDay()],month:MONTHS[d.getMonth()],year:d.getFullYear(),dayNum:d.getDate(),className:cls.title,cid:cls._seriesId||cls.id,time:cls.time,status:"presente"});
    }
    // Include paused classes
    if(cls.paused||cls.cancelType==="paused"){
      const d=new Date(cls.date+"T12:00:00");
      const wD=["Domingo","Lunes","Martes","Miércoles","Jueves","Viernes","Sábado"];
      attLogs.push({date:cls.date,day:wD[d.getDay()],month:MONTHS[d.getMonth()],year:d.getFullYear(),dayNum:d.getDate(),className:cls.title,time:cls.time||"",status:"pausada"});
    }
    // Include cancelled classes
    if(cls.cancelled&&cls.cancelType==="cancelled"){
      const d=new Date(cls.date+"T12:00:00");
      const wD=["Domingo","Lunes","Martes","Miércoles","Jueves","Viernes","Sábado"];
      attLogs.push({date:cls.date,day:wD[d.getDay()],month:MONTHS[d.getMonth()],year:d.getFullYear(),dayNum:d.getDate(),className:cls.title,time:cls.time||"",status:"cancelada"});
    }
  });
  attLogs.sort((a,b)=>b.date.localeCompare(a.date));
  const byMonth={};
  attLogs.forEach(l=>{const k=l.month+" "+l.year;if(!byMonth[k])byMonth[k]=[];byMonth[k].push(l);});
  // Single report model for BOTH Descargar and Compartir (built from the same attLogs the screen renders).
  const attReport=buildAttendanceReport(attLogs);
  const attExport=useAttendanceReportExport(s.name,attReport);
  const ATT_STATUS_LABEL={
    presente:{text:"✓ Presente",short:"✓",color:"#2E7D32",bg:"#EDFBEC"},
    ausente_dada:{text:"Ausente",short:"Ausente",color:"#E65100",bg:"#FFF3E0"},
    pausada:{text:"Pausada",short:"Pausada",color:"#E65100",bg:"#FFF3E0"},
    cancelada:{text:"Cancelada",short:"Cancelada",color:"#C62828",bg:"#FFF0F0"},
  };

  // Badge — same 3 sources and same priority order as the previous "PAGO:" pill
  // (pagoCombo > pagoIndividual > Mensual > sin paquete). Lifted above the header so
  // it can render inline with "ESTADO DE CLASES" when that section exists, falling
  // back to the header only when there's no Combo/Individual section to sit next to.
  const pagoCombo=getClassEntitlements(s).filter(c=>c.packType==="combo").slice(-1)[0];
  const pagoIndividual=getClassEntitlements(s).filter(c=>c.packType==="individual").slice(-1)[0];
  const hasMensual=getAllMensualEntitlements(s).length>0;
  // The ONE modern mensual obligation this card shows (ESTADO MENSUAL below) — also the exact combo
  // PagoModal pays into, passed explicitly, never re-picked there by any "first/last mensual" rule.
  const displayedModernMensual=getModernMensualEntitlements(s).slice(-1)[0]||null;
  const badgeLabel=pagoCombo?"COMBO "+pagoCombo.total:pagoIndividual?"INDIVIDUAL":hasMensual?"MENSUAL":"SIN PAQUETE";
  const hasClassSection=getVisibleClassEntitlements(s,classes).length>0;

  return (
    <>
      <WhiteCard style={{marginBottom:12,}}>
        <div style={{display:"flex",alignItems:"flex-start",gap:12,marginBottom:8}}>
          <div style={{width:48,height:48,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:15,fontWeight:700,color:C.white,flexShrink:0}}>{s.avatar}</div>
          <div style={{flex:1,textAlign:"left",minWidth:0}}>
            <div style={{fontWeight:900,fontSize:17,color:C.text,lineHeight:1.15,textAlign:"left"}}>{s.name}</div>
            {(()=>{
              const scheduleText=[classDays.length>0?classDays.join(", "):null,classTime?classTime+(classCourt?" · "+classCourt:""):null].filter(Boolean).join(" · ");
              if(!scheduleText) return null;
              return <div style={{fontSize:12,color:C.mutedDark,marginTop:3}}>{scheduleText}</div>;
            })()}
            {!hasClassSection&&(
              <div style={{marginTop:3}}>
                <span style={{fontSize:11,fontWeight:800,padding:"3px 9px",borderRadius:20,background:C.blueL,color:C.blue2}}>{badgeLabel}</span>
              </div>
            )}
          </div>
          <div style={{display:"flex",gap:6,flexShrink:0}}>
            <button onClick={()=>setShowHistory(true)} aria-label="Historial de pagos" title="Historial" style={{width:38,height:38,background:C.blueL,border:"none",borderRadius:10,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke={C.blue2} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M6 2h12v18l-3-2-3 2-3-2-3 2V2z"/><line x1="9" y1="7" x2="15" y2="7"/><line x1="9" y1="11" x2="15" y2="11"/></svg>
            </button>
            <button onClick={()=>setShowAtt(true)} aria-label="Registrar asistencia" title="Asistencia" style={{width:38,height:38,background:C.blueL,border:"none",borderRadius:10,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke={C.blue2} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><circle cx="9" cy="7" r="4"/><path d="M3 21v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2"/><polyline points="16 11 18 13 22 9"/></svg>
            </button>
          </div>
        </div>
        {(()=>{
          const groupNames=[...new Set(classes.filter(c=>(c.students||[]).includes(s.id)).map(c=>c.title))];
          if(groupNames.length===0) return null;
          return <div style={{fontSize:11,color:C.mutedDark,textAlign:"left"}}><span style={{fontWeight:800}}>GRUPOS:</span> {groupNames.join(", ")}</div>;
        })()}
        {/* ESTADO DE CLASES — Combo + Individual, independiente de Mensual */}
        {hasClassSection&&(()=>{
          const {noPagadas,pagadas,realizadas,restantes,canceladas,reprogramadas,aReprogramar,pausadas,totalEntitlementCombo,realizadasCombo}=getAccountCounters(s,classes);
          // Realizadas siempre visible mientras haya actividad Combo/Individual — nunca
          // se oculta por el tipo de una sola obligación arbitraria.
          const cols=[
            noPagadas>0&&{n:noPagadas,label:"No pagadas",color:"#C62828",bg:"#FFEBEE"},
            {n:pagadas,label:"Pagadas",color:"#2E7D32",bg:"#EDFBEC"},
            {n:realizadas,label:"Realizadas",color:"#616161",bg:"#F5F5F5"},
            {n:restantes,label:"Restantes",color:C.blue2,bg:C.blueL},
          ].filter(Boolean);
          // La barra de progreso sigue siendo exclusivamente del Combo.
          const showProgress=totalEntitlementCombo>0;
          const extraCols=[
            canceladas>0&&{n:canceladas,label:"Cancelada",color:"#C62828",bg:"#FFF0F0"},
            reprogramadas>0&&{n:reprogramadas,label:"Reprogramada",color:"#2E7D32",bg:"#E8F5E9"},
            aReprogramar>0&&{n:aReprogramar,label:"A Reprog.",color:"#1565C0",bg:"#E3F2FD"},
            pausadas>0&&{n:pausadas,label:"Pausada",color:"#E65100",bg:"#FFF3E0"},
          ].filter(Boolean);
          // Payment status bar/stripe color — a pure presentation condition on noPagadas
          // (already computed by getAccountCounters above, never recalculated here).
          // Independent of realizadasCombo/restantes/combo-completion: a combo can be
          // 100% realizado and still show rojo if it isn't 100% pagado, and vice versa.
          const paymentBarColor=noPagadas>0?"#C62828":C.green;
          return (
            <div style={{marginBottom:12}}>
              <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:8}}>
                <span style={{fontSize:11,fontWeight:800,color:C.blue2,letterSpacing:1}}>ESTADO DE CLASES</span>
                <span style={{fontSize:11,fontWeight:800,padding:"3px 9px",borderRadius:20,background:C.blueL,color:C.blue2,flexShrink:0}}>{badgeLabel}</span>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"repeat("+cols.length+",1fr)",gap:5,marginBottom:8}}>
                {cols.map((col,i)=>(
                  <div key={i} style={{background:col.bg,borderRadius:10,padding:"8px 4px",textAlign:"center"}}>
                    <div style={{fontSize:22,fontWeight:900,color:col.color,lineHeight:1}}>{col.n}</div>
                    <div style={{fontSize:8.5,fontWeight:700,color:col.color,marginTop:2,lineHeight:1.15}}>{col.label}</div>
                  </div>
                ))}
              </div>
              <div style={{marginBottom:extraCols.length>0?8:0}}>
                {showProgress?(
                  <ComboProgressBar realizadasCombo={realizadasCombo} totalEntitlementCombo={totalEntitlementCombo} noPagadas={noPagadas}/>
                ):(
                  // Individual puro (sin Combo activo): solo la raya de estado de pago,
                  // sin texto "Progreso"/"N de N" ni porcentaje inventado.
                  <div style={{height:5,borderRadius:999,background:paymentBarColor}}/>
                )}
              </div>
              {extraCols.length>0&&(
                <div style={{display:"grid",gridTemplateColumns:"repeat("+extraCols.length+",1fr)",gap:5}}>
                  {extraCols.map((col,i)=>(
                    <div key={i} style={{background:col.bg,borderRadius:9,padding:"6px 4px",textAlign:"center"}}>
                      <div style={{fontSize:16,fontWeight:900,color:col.color,lineHeight:1}}>{col.n}</div>
                      <div style={{fontSize:8,fontWeight:700,color:col.color,marginTop:2,lineHeight:1.1}}>{col.label}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })()}

        {/* ESTADO MENSUAL — caja separada, puede coexistir con la de Combo/Individual
            de arriba. hasMensual cubre moderno (isModernMensual) y legacy (sin
            mensualidades[], con o sin cobroDia); cada ruta conserva exactamente su
            lógica original, solo cambia el gate externo. */}
        {getAllMensualEntitlements(s).length>0&&(()=>{
          const modernMensual=displayedModernMensual;
          if(modernMensual){
            // Shared reading (buildMensualSummary) — the Student Portal shows the same states from the same helper.
            const {isMora,isAlDia,diasV,moraMonths,nextMes,showNext,nextPaid,nextMonto}=buildMensualSummary(modernMensual);
            return (
              <div style={{marginBottom:12}}>
                <div style={{fontSize:11,fontWeight:800,color:C.blue2,letterSpacing:1,marginBottom:6}}>ESTADO MENSUAL</div>
                <div style={{background:isAlDia?"#E8F5E9":isMora?"#FFEBEE":"#FFF8E1",borderRadius:12,padding:"10px",textAlign:"center",border:"1.5px solid "+(isAlDia?"#66BB6A":isMora?"#EF5350":"#FFB74D"),marginBottom:6}}>
                  <div style={{fontSize:22,fontWeight:900,color:isAlDia?"#2E7D32":isMora?"#C62828":"#F57F17"}}>{isAlDia?"✓":isMora?diasV+"d":"⏳"}</div>
                  <div style={{fontSize:12,fontWeight:700,color:isAlDia?"#2E7D32":isMora?"#C62828":"#F57F17",marginTop:3}}>{isAlDia?"Al día":isMora?"En mora":"Pendiente"}</div>
                </div>
                <div style={{fontSize:10.5,color:C.mutedDark,textAlign:"center",lineHeight:1.4}}>
                  Cobro: día {modernMensual.cobroDia} de cada mes · Gracia: {modernMensual.graciaDias||5} días
                  {isMora&&<span style={{color:"#C62828",fontWeight:700}}> — Debe {moraMonths.join(", ")}</span>}
                </div>
                {(()=>{
                  // Próxima mensualidad (buildMensualSummary): the month right after the current one.
                  if(!showNext) return null;
                  return (
                    <div style={{marginTop:10,background:nextPaid?"#E8F5E9":"#FFF8E1",borderRadius:10,padding:"9px 12px",display:"flex",alignItems:"center",justifyContent:"space-between",gap:8}}>
                      <div style={{fontSize:12,color:"#1A237E",lineHeight:1.35,textAlign:"left"}}>
                        <span style={{fontWeight:700,color:C.mutedDark}}>Próxima mensualidad:</span><br/>
                        <b>{mensualPeriodLabel(nextMes)+" · "+fmtMoney(nextMonto)}</b>
                      </div>
                      {nextPaid&&<span style={{fontSize:10,fontWeight:700,color:"#2E7D32",background:C.white,border:"1px solid #66BB6A",borderRadius:20,padding:"3px 9px",whiteSpace:"nowrap"}}>✓ Pagado</span>}
                    </div>
                  );
                })()}
              </div>
            );
          }
          // Mensual legacy (sin mensualidades[], con o sin cobroDia) — misma lógica original, solo re-gateada.
          const legacyEntries=getAllMensualEntitlements(s).filter(c=>!isModernMensual(c));
          const legacyMensual=legacyEntries[legacyEntries.length-1];
          if(!legacyMensual) return null;
          const {diffDays,overdue}=buildMensualLegacySummary(legacyMensual);
          return (
            <div style={{marginBottom:12}}>
              <div style={{fontSize:11,fontWeight:800,color:C.blue2,letterSpacing:1,marginBottom:6}}>ESTADO MENSUAL</div>
              <div style={{background:overdue?"#FFEBEE":"#EDFBEC",borderRadius:12,padding:"10px 14px",textAlign:"center"}}>
                {overdue?<><div style={{fontSize:26,fontWeight:900,color:"#C62828",lineHeight:1}}>{diffDays}</div><div style={{fontSize:11,fontWeight:700,color:"#C62828",marginTop:2}}>días vencido</div></>
                :<><div style={{fontSize:14,fontWeight:900,color:"#43A047"}}>Pago al Día ✓</div></>}
              </div>
            </div>
          );
        })()}

        {/* Action buttons - horizontal */}
        {(()=>{
          // Check if renewal button should show — must be an actual Combo, never an
          // Individual: a trailing Individual in s.combos must never hide/suppress a
          // Combo's renewal prompt (picks by packType, not by array position).
          const lastComboS=getClassEntitlements(s).filter(c=>c.packType==="combo").slice(-1)[0];
          // Renewal only offers once the combo is truly closed — fully paid AND every
          // slot fulfilled (a reprogrammed slot counts by its rescheduledTo, a pending
          // reprogramming without a date yet never counts) — same definition isComboClosed
          // already uses elsewhere, so this can't drift into a second "combo done" rule.
          const showRenewal=!!lastComboS&&isComboClosed(lastComboS,myClassesH,s.id);
          // Mensual renewal
          const isMensualCombo=combo&&(combo.total===null&&combo.packType!=="individual")||(combo?.packType==="mensual");
          const showMensualRenewal=isMensualCombo&&combo?.paid===true&&(()=>{
            const lastDate=combo?.payDate||combo?.date||TODAY_DATE;
            const lastPay=new Date(lastDate+"T12:00:00");
            const nextDue=new Date(lastPay.getFullYear(),lastPay.getMonth()+1,lastPay.getDate());
            const today=new Date(TODAY_DATE+"T12:00:00");
            const daysLeft=Math.floor((nextDue-today)/(1000*60*60*24));
            return daysLeft>=0&&daysLeft<=5;
          })();
          const handleRenew=()=>{
            if(lastComboS&&renewThroughRelease(releaseRenewal,s.id)) return;
            if(lastComboS){
              // Generate next dates after the last combo's EFFECTIVE end (reschedule chains included)
              const clsDays=myClassesH.length>0?myClassesH[0].days:[];
              // classDowSetFrom, not a raw DAY_MAP lookup — see the identical fix a few lines
              // above in PaymentCard's own renewal button for why a raw lookup can hide an
              // invalid calendar from buildRenewalDates' dowSet.size===0 check.
              const dowSet=classDowSetFrom(clsDays);
              const renewal=buildRenewalDates({combo:lastComboS,dcCandidates:getComboDcCandidates(myClassesH,lastComboS),dowSet,fallbackDate:TODAY_DATE});
              if(!renewal.ok){alert(renewalBlockedMessage(renewal.reason));return;}
              const nextDates=renewal.dates;
              // sourceClassId: preserve the exact origin of the combo being renewed
              // when known (same obligation/class/series continuing); only infer from
              // the student's own classes when it's legacy AND unambiguous (exactly
              // one class); never invented otherwise.
              let renewSourceClassId=lastComboS.sourceClassId;
              if(renewSourceClassId===undefined&&myClassesH.length===1){
                renewSourceClassId=myClassesH[0]._seriesId||myClassesH[0].id;
              }
              const newCombo={id:(s.combos||[]).length+1,total:lastComboS.total,packType:lastComboS.packType||"combo",sourceClassId:renewSourceClassId,used:0,paid:false,paidCount:0,date:nextDates[0]||TODAY_DATE,amount:lastComboS.amount,dates:nextDates,payments:[]};
              onUpdate({...s,combos:[...(s.combos||[]),newCombo]});
            }
          };
          return (
        <div style={{display:"flex",gap:8,flexDirection:"column"}}>
          {(showRenewal||showMensualRenewal)&&(
            <button onClick={handleRenew} style={{padding:"11px",borderRadius:12,border:"none",background:"linear-gradient(135deg,#1565C0,#1976D2)",color:"#fff",fontSize:13,cursor:"pointer",fontWeight:800,display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
              🔄 Renovar combo
            </button>
          )}
          <div style={{display:"flex",gap:8,alignItems:"stretch"}}>
            {!combo?(
              <button onClick={()=>setShowPago(true)} style={{flex:1,padding:"12px",borderRadius:12,border:"2px dashed "+C.blue2,background:C.blueL,color:C.blue2,fontSize:13,cursor:"pointer",fontWeight:800,display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={C.blue2} strokeWidth="2.5" strokeLinecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
                Asignar paquete
              </button>
            ):(
              <button onClick={()=>setShowPago(true)} style={{flex:1,padding:"13px",borderRadius:12,border:"none",background:"linear-gradient(135deg,#52C048,#65CE5A)",color:"#fff",fontSize:14,cursor:"pointer",fontWeight:800}}>Detalles de Pagos</button>
            )}
            <button onClick={()=>setShowRecordatorio(true)} style={{padding:"10px 14px",borderRadius:10,border:"1.5px solid #65CE5A",background:C.white,color:"#2E7D32",fontSize:12,cursor:"pointer",fontWeight:700,whiteSpace:"nowrap"}}>Recordatorio</button>
          </div>
        </div>
          );
        })()}
      </WhiteCard>

      {showPago&&<PagoModal releaseRenewal={releaseRenewal} fusedRepair={fusedRepair} s={s} combo={combo} newClasses={newClasses} setNewClasses={setNewClasses} newAmount={newAmount} setNewAmount={setNewAmount} newDate={newDate} setNewDate={setNewDate} onClose={()=>setShowPago(false)} onUpdate={onUpdate} classes={classes} addIncome={addIncome} packages={packages} sendNotification={sendNotification} isStudentActiveNow={isStudentActiveNow} mensualCombo={displayedModernMensual} onRecordMensualPayment={onRecordMensualPayment} onSaveMensualAmount={onSaveMensualAmount} onVoidMensualPayment={onVoidMensualPayment} expenses={expenses}/>}

      {showHistory&&(()=>{
        // Historial de Pagos — read-only record. ONE list, built once: the left tabs render it and the
        // detail panel resolves the selection by each entry's stable key, never by an index into a
        // second, differently-filtered list. A mensualidad is listed when paid, or while a half-done
        // void still has its income active (shown as such, operable only from Detalles de Pagos).
        // Selection key = the record's own identity (its combo's identity + the payment's own fields /
        // the mensualidad's mes), never a position in any array — reordering, filtering or adding
        // records can never make a selection show another payment's data.
        // One entry per payment EVENT of each month (historialPagos): a voided payment stays listed as
        // anulado next to the later one that replaced it — the record, not just the current state.
        // Built by buildStudentPaymentHistory, the same list the Student Portal filters for its own view.
        const historyPayments=buildStudentPaymentHistory(s,expenses);
        const selected=historyPayments.find(x=>x.key===histKey)||historyPayments[historyPayments.length-1]||null;
        const wDFull=["Domingo","Lunes","Martes","Miércoles","Jueves","Viernes","Sábado"];
        const mNShort=["Ene","Feb","Mar","Abr","May","Jun","Jul","Ago","Sep","Oct","Nov","Dic"];
        const fmtDate=(ds)=>{const d=new Date(ds+"T12:00:00");return wDFull[d.getDay()]+" "+d.getDate()+" "+mNShort[d.getMonth()];};
        const methodLabel={"efectivo":"💵 Efectivo","transferencia":"🏦 Transferencia","tarjeta":"💳 Tarjeta"};
        return (
        <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:999,display:"flex",flexDirection:"column",background:C.bg}}>
          {/* Header */}
          <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"calc(14px + var(--safe-top)) 16px 14px",display:"flex",alignItems:"center",gap:12,flexShrink:0}}>
            <button onClick={()=>setShowHistory(false)} style={{background:C.whiteA,border:"none",borderRadius:"50%",width:32,height:32,cursor:"pointer",color:C.white,fontSize:20,display:"flex",alignItems:"center",justifyContent:"center"}}>{"‹"}</button>
            <div style={{flex:1}}><div style={{fontWeight:800,fontSize:16,color:C.white}}>Historial de Pagos</div><div style={{fontSize:12,color:C.muted}}>{s.name}</div></div>
          </div>
          {/* Body: vertical tabs left + detail right */}
          <div style={{flex:1,display:"flex",overflow:"hidden"}}>
            {/* Left tabs - one per payment transaction */}
            <div style={{width:110,borderRight:"1px solid "+C.border,overflowY:"auto",background:C.white,flexShrink:0}}>
              {historyPayments.length===0
                ?<div style={{padding:12,fontSize:11,color:C.mutedDark,textAlign:"center"}}>Sin pagos</div>
                :[...historyPayments].reverse().map(p=>{
                  const isActive=!!selected&&selected.key===p.key;
                  const d=new Date((p.date||"2026-01-01")+"T12:00:00");
                  return (
                    <div key={p.key} onClick={()=>setHistKey(p.key)} style={{padding:"12px 10px",borderBottom:"1px solid "+C.border,cursor:"pointer",background:isActive?"linear-gradient(135deg,#0D1B4B,#1A3DB5)":C.white,borderLeft:isActive?"3px solid "+C.blue2:"3px solid transparent"}}>
                      <div style={{fontSize:11,fontWeight:800,color:isActive?C.white:C.text}}>{d.getDate()+" "+mNShort[d.getMonth()]}</div>
                      <div style={{fontSize:10,color:isActive?"rgba(255,255,255,0.8)":C.mutedDark,marginTop:2}}>{p.comboTotal===null?"Mensual":p.qty+" clase"+(p.qty>1?"s":"")}</div>
                      <div style={{marginTop:4,width:8,height:8,borderRadius:"50%",background:p.eventEstado==="incompleta"?"#E65100":p.eventEstado==="anulado"?"#9E9E9E":"#43A047"}}></div>
                    </div>
                  );
                })}
            </div>
            {/* Right detail */}
            <div style={{flex:1,overflowY:"auto",padding:16}}>
              {(()=>{
                if(!selected) return <div style={{textAlign:"center",padding:"40px 0",color:C.mutedDark}}>Sin historial de pagos</div>;
                // The classes' effective dates (reprogrammings and their chains); the stored payment is never changed.
                // dates stay the stored ones; dateChains adds each class's reprogramming path (shown like Detalles de Pagos).
                const p={...selected,dateChains:paymentDateChains(s,selected,classes)};
                // Mensual entries are payment events: pagado (the active one), anulado (kept as history)
                // or incompleta (a half-done void — completed only from Detalles de Pagos).
                const isMensualEvent=!!p.eventEstado;
                const isIncompleteRecovery=p.eventEstado==="incompleta";
                const isAnulado=p.eventEstado==="anulado";
                const estadoColor=isIncompleteRecovery?"#E65100":isAnulado?C.mutedDark:C.green;
                const ddmm=(d)=>formatDateDDMMYYYY(d)||"";
                const eventEstadoText=(ev)=>ev.estado==="incompleta"?"⏳ Anulación incompleta":ev.estado==="anulado"?("Anulado"+(ev.anuladoEl?" el "+ddmm(ev.anuladoEl):"")):("✓ Pagado"+(ev.fechaPago?" el "+ddmm(ev.fechaPago):""));
                return (
                  <>
                    <WhiteCard style={{marginBottom:14}}>
                      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12}}>
                        <div style={{fontSize:15,fontWeight:800,color:C.text}}>{p.detail?("📅 "+p.detail):("📦 "+p.qty+" clase"+(p.qty>1?"s":"")+" pagadas")}</div>
                        {(!isMensualEvent||p.isActive)&&<button onClick={()=>setShowComprobante({...p,studentName:s.name})} style={{background:C.blueL,border:"1px solid "+C.border,borderRadius:10,padding:"6px 10px",cursor:"pointer",display:"flex",alignItems:"center",gap:5}}>
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={C.blue2} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12v8a2 2 0 002 2h12a2 2 0 002-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg>
                          <span style={{fontSize:11,fontWeight:700,color:C.blue2}}>Compartir</span>
                        </button>}
                      </div>
                      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
                        {[
                          {l:"Fecha de pago",v:p.date?fmtDate(p.date):"—"},
                          {l:"Monto",v:fmtMoneyShort(p.amount)},
                          {l:"Forma de pago",v:methodLabel[p.method]||"💵 Efectivo"},
                          ...(p.detail?[{l:"Período",v:p.detail}]:[]),
                          {l:"Estado",v:isMensualEvent?eventEstadoText({estado:p.eventEstado,anuladoEl:p.anuladoEl,fechaPago:p.date}):"✓ Pagado"},
                        ].map(f=>(
                          <div key={f.l}>
                            <div style={{fontSize:10,fontWeight:700,color:C.mutedDark,marginBottom:3}}>{f.l.toUpperCase()}</div>
                            <div style={{fontSize:13,fontWeight:700,color:f.l==="Estado"?estadoColor:C.text}}>{f.v}</div>
                          </div>
                        ))}
                      </div>
                      {isIncompleteRecovery&&(
                        <div style={{fontSize:11,color:C.mutedDark,marginTop:10,lineHeight:1.4}}>Completá la anulación desde Detalles de Pagos.</div>
                      )}
                    </WhiteCard>
                    {isMensualEvent&&(
                      <WhiteCard style={{marginBottom:14}}>
                        <div style={{fontSize:12,fontWeight:700,color:C.mutedDark,marginBottom:10}}>{mensualPeriodLabel(p.mes).toUpperCase()}</div>
                        {p.monthEvents.map((ev,i)=>(
                          <div key={(ev.pagoLinkId===null?"sin-vinculo:"+ev.estado:ev.pagoLinkId)} style={{padding:"8px 0",borderBottom:i<p.monthEvents.length-1?"1px solid "+C.border:"none"}}>
                            <div style={{fontSize:12,fontWeight:700,color:C.text}}>{"Pago: "+(ev.fechaPago?ddmm(ev.fechaPago):"—")+" · "+fmtMoneyShort(ev.monto)+" · "+(methodLabel[ev.method]||"💵 Efectivo")}</div>
                            <div style={{fontSize:11,fontWeight:700,color:ev.estado==="incompleta"?"#E65100":ev.estado==="anulado"?C.mutedDark:C.green,marginTop:2}}>{eventEstadoText(ev)}</div>
                          </div>
                        ))}
                      </WhiteCard>
                    )}
                    {p.dates&&p.dates.length>0&&p.qty>0?(
                      <WhiteCard>
                        <div style={{fontSize:12,fontWeight:700,color:C.mutedDark,marginBottom:10}}>FECHAS DE CLASE</div>
                        {p.dates.map((ds,i)=>{
                          // A reprogrammed class: its original date, then "↳" each later date like Detalles de Pagos
                          // (green, indented); one number, "Pagada" only on the final date.
                          const chain=(p.dateChains&&p.dateChains[i])||[ds];
                          const paidPill=<span style={{fontSize:10,padding:"2px 8px",borderRadius:20,background:C.greenL,color:C.green,fontWeight:700}}>Pagada</span>;
                          const num=<div style={{width:26,height:26,borderRadius:"50%",background:C.greenL,border:"2px solid "+C.green,display:"flex",alignItems:"center",justifyContent:"center",fontSize:10,fontWeight:800,color:C.green,flexShrink:0}}>{i+1}</div>;
                          if(chain.length<=1) return (
                            <div key={i} style={{display:"flex",alignItems:"center",gap:10,padding:"7px 0",borderBottom:i<p.dates.length-1?"1px solid "+C.border:"none"}}>
                              {num}
                              <div style={{flex:1,fontSize:12,fontWeight:600,color:C.text}}>{fmtDate(ds)}</div>
                              {paidPill}
                            </div>
                          );
                          return (
                            <div key={i} data-history-chain={i+1} style={{padding:"7px 0",borderBottom:i<p.dates.length-1?"1px solid "+C.border:"none"}}>
                              <div style={{display:"flex",alignItems:"center",gap:10}}>
                                {num}
                                <div style={{flex:1,fontSize:12,fontWeight:600,color:C.text}}>{fmtDate(chain[0])}</div>
                              </div>
                              {chain.slice(1).map((d,k)=>(
                                <div key={k} style={{display:"flex",alignItems:"center",gap:8,marginTop:6,marginLeft:36+k*12,paddingLeft:10,borderLeft:"2px solid #A5D6A7"}}>
                                  <div style={{flex:1,fontSize:12,fontWeight:600,color:"#2E7D32"}}>↳ {fmtDate(d)}</div>
                                  {k===chain.length-2&&paidPill}
                                </div>
                              ))}
                            </div>
                          );
                        })}
                      </WhiteCard>
                    ):(!p.qty||p.qty===0)&&p.date?(
                      <WhiteCard>
                        <div style={{fontSize:12,fontWeight:700,color:C.mutedDark,marginBottom:10}}>FECHA DE PAGO</div>
                        <div style={{display:"flex",alignItems:"center",gap:10,padding:"7px 0"}}>
                          <div style={{width:26,height:26,borderRadius:"50%",background:C.greenL,border:"2px solid "+C.green,display:"flex",alignItems:"center",justifyContent:"center",fontSize:14,color:C.green,flexShrink:0}}>✓</div>
                          <div style={{flex:1,fontSize:13,fontWeight:700,color:C.text}}>{fmtDate(p.date)}</div>
                          <span style={{fontSize:10,padding:"2px 8px",borderRadius:20,background:C.greenL,color:C.green,fontWeight:700}}>Mensual</span>
                        </div>
                      </WhiteCard>
                    ):null}
                  </>
                );
              })()}
            </div>
          </div>
        </div>
        );
      })()}

      {/* Recordatorio modal */}
      {showRecordatorio&&<RecordatorioModal student={s} onClose={()=>setShowRecordatorio(false)} sendNotification={sendNotification} getRem={()=>getRem(s,classes)} getCombo={()=>getCombo(s)} isStudentActiveNow={isStudentActiveNow}/>}

      {/* Comprobante de pago */}
      {showComprobante&&(()=>{
        const p=showComprobante;
        const mLabel={"efectivo":"Efectivo","transferencia":"Transferencia","tarjeta":"Tarjeta"};
        const mN=["Enero","Febrero","Marzo","Abril","Mayo","Junio","Julio","Agosto","Septiembre","Octubre","Noviembre","Diciembre"];
        const fmtLong=(ds)=>{const d=new Date(ds+"T12:00:00");return d.getDate()+" de "+mN[d.getMonth()]+" "+d.getFullYear();};
        const handleShare=async()=>{
          try{
            const mN2=["Ene","Feb","Mar","Abr","May","Jun","Jul","Ago","Sep","Oct","Nov","Dic"];
            const fmtShort=(ds)=>{const d=new Date(ds+"T12:00:00");return d.getDate()+" "+mN2[d.getMonth()];};
            const dates=p.dates||[];
            // Each class: its stored date, or — reprogrammed — the original plus one "↳" line per later date.
            const chains=dates.map((ds,i)=>(p.dateChains&&p.dateChains[i])||[ds]);
            const lineCount=chains.reduce((n,c)=>n+c.length,0);
            const canvasH=340+(dates.length>0?40+lineCount*28:0)+60;
            const canvas=document.createElement("canvas");
            canvas.width=600; canvas.height=canvasH;
            const ctx=canvas.getContext("2d");
            // Background
            ctx.fillStyle="#ffffff"; ctx.fillRect(0,0,600,canvasH);
            // Header gradient
            const grad=ctx.createLinearGradient(0,0,600,160);
            grad.addColorStop(0,"#0D1B4B"); grad.addColorStop(1,"#1A3DB5");
            ctx.fillStyle=grad; ctx.fillRect(0,0,600,160);
            // Header text
            ctx.fillStyle="rgba(255,255,255,0.7)"; ctx.font="bold 14px Arial"; ctx.textAlign="center";
            ctx.fillText("COMPROBANTE DE PAGO",300,40);
            ctx.fillStyle="#ffffff"; ctx.font="bold 40px Arial";
            ctx.fillText(fmtMoneyShort(p.amount),300,95);
            ctx.fillStyle="rgba(255,255,255,0.8)"; ctx.font="16px Arial";
            ctx.fillText(fmtLong(p.date||TODAY_DATE),300,130);
            // Body rows
            ctx.textAlign="left";
            const rows=[
              ["ALUMNO", p.studentName],
              ["CLASES", p.qty>0?p.qty+" clase"+(p.qty>1?"s":""):"Plan Mensual"],
              ["FORMA DE PAGO", mLabel[p.method]||"Efectivo"],
              ["MONTO", fmtMoneyShort(p.amount)],
            ];
            rows.forEach((r,i)=>{
              const y=190+i*40;
              ctx.fillStyle="#6B7BAD"; ctx.font="bold 12px Arial"; ctx.fillText(r[0],40,y);
              ctx.fillStyle="#0D1B4B"; ctx.font="bold 15px Arial"; ctx.fillText(r[1],200,y);
              ctx.strokeStyle="#EEF2FF"; ctx.lineWidth=1;
              ctx.beginPath(); ctx.moveTo(40,y+10); ctx.lineTo(560,y+10); ctx.stroke();
            });
            let yOff=350;
            // Dates section
            if(dates.length>0){
              ctx.fillStyle="#6B7BAD"; ctx.font="bold 12px Arial"; ctx.fillText("FECHAS DE CLASE",40,yOff);
              yOff+=20;
              chains.forEach((chain,i)=>{
                ctx.fillStyle="#0D1B4B"; ctx.font="13px Arial";
                ctx.fillText((i+1)+".  "+fmtShort(chain[0]),40,yOff);
                if(chain.length<=1){ctx.fillStyle="#43A047"; ctx.font="bold 11px Arial"; ctx.fillText("Pagada",200,yOff);}
                yOff+=28;
                chain.slice(1).forEach((x,k)=>{
                  ctx.fillStyle="#2E7D32"; ctx.font="13px Arial";
                  ctx.fillText("↳ "+fmtShort(x),62+k*12,yOff);
                  if(k===chain.length-2){ctx.fillStyle="#43A047"; ctx.font="bold 11px Arial"; ctx.fillText("Pagada",200,yOff);}
                  yOff+=28;
                });
              });
            }
            // Confirmed badge
            ctx.fillStyle="#EDFBEC";
            ctx.beginPath(); ctx.roundRect(40,yOff+10,520,50,12); ctx.fill();
            ctx.fillStyle="#2E7D32"; ctx.font="bold 16px Arial"; ctx.textAlign="center";
            ctx.fillText("✓ Pago confirmado",300,yOff+42);
            // Footer
            ctx.fillStyle="#9BACCB"; ctx.font="bold 12px Arial";
            ctx.fillText("izicoach",300,canvasH-20);
            // Share/download
            const url=canvas.toDataURL("image/png");
            if(navigator.share&&navigator.canShare){
              const blob=await(await fetch(url)).blob();
              const file=new File([blob],"comprobante.png",{type:"image/png"});
              if(navigator.canShare({files:[file]})){
                await navigator.share({files:[file],title:"Comprobante de pago"});
                return;
              }
            }
            const a=document.createElement("a");
            a.href=url; a.download="comprobante-"+p.studentName+".png"; a.click();
          }catch(e){
            alert("No se pudo compartir. Intentá de nuevo.");
          }
        };
        return (
          <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.6)",zIndex:1099,display:"flex",alignItems:"center",justifyContent:"center",padding:"0 20px"}} onClick={()=>setShowComprobante(null)}>
            <div style={{width:"100%",maxWidth:380}} onClick={e=>e.stopPropagation()}>
              <div id="comprobante-card" style={{background:"#fff",borderRadius:20,overflow:"hidden",boxShadow:"0 20px 60px rgba(0,0,0,0.3)"}}>
                <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"20px 20px 24px",textAlign:"center"}}>
                  <div style={{fontSize:11,color:"rgba(255,255,255,0.7)",letterSpacing:2,marginBottom:6}}>COMPROBANTE DE PAGO</div>
                  <div style={{fontSize:28,fontWeight:900,color:"#fff",marginBottom:4}}>{fmtMoneyShort(p.amount)}</div>
                  <div style={{fontSize:13,color:"rgba(255,255,255,0.8)"}}>{fmtLong(p.date||TODAY_DATE)}</div>
                </div>
                <div style={{padding:20}}>
                  <div style={{display:"flex",justifyContent:"space-between",marginBottom:14,paddingBottom:14,borderBottom:"1px solid #EEF2FF"}}>
                    <div style={{fontSize:12,color:"#6B7BAD",fontWeight:600}}>ALUMNO</div>
                    <div style={{fontSize:14,fontWeight:800,color:"#0D1B4B"}}>{p.studentName}</div>
                  </div>
                  <div style={{display:"flex",justifyContent:"space-between",marginBottom:12}}>
                    <div style={{fontSize:12,color:"#6B7BAD",fontWeight:600}}>CLASES</div>
                    <div style={{fontSize:14,fontWeight:700,color:"#0D1B4B"}}>{p.qty>0?p.qty+" clase"+(p.qty>1?"s":""):"Plan Mensual"}</div>
                  </div>
                  <div style={{display:"flex",justifyContent:"space-between",marginBottom:12}}>
                    <div style={{fontSize:12,color:"#6B7BAD",fontWeight:600}}>FORMA DE PAGO</div>
                    <div style={{fontSize:14,fontWeight:700,color:"#0D1B4B"}}>{mLabel[p.method]||"Efectivo"}</div>
                  </div>
                  <div style={{background:"#EDFBEC",borderRadius:12,padding:"12px 16px",display:"flex",alignItems:"center",gap:10,marginTop:16}}>
                    <div style={{width:28,height:28,borderRadius:"50%",background:"#65CE5A",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
                    </div>
                    <div style={{fontSize:13,fontWeight:700,color:"#2E7D32"}}>Pago confirmado</div>
                  </div>
                  {p.dates&&p.dates.length>0&&(
                    <div style={{marginTop:14}}>
                      <div style={{fontSize:11,fontWeight:700,color:"#6B7BAD",marginBottom:8}}>FECHAS DE CLASE</div>
                      {p.dates.map((ds,i)=>{
                        const mN3=["Ene","Feb","Mar","Abr","May","Jun","Jul","Ago","Sep","Oct","Nov","Dic"];
                        const short=(x)=>{const d=new Date(x+"T12:00:00");return d.getDate()+" "+mN3[d.getMonth()];};
                        const chain=(p.dateChains&&p.dateChains[i])||[ds];
                        const paidPill=<span style={{fontSize:10,padding:"2px 8px",borderRadius:20,background:"#EDFBEC",color:"#43A047",fontWeight:700}}>Pagada</span>;
                        if(chain.length<=1) return (
                          <div key={i} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"5px 0",borderBottom:"1px solid #EEF2FF"}}>
                            <span style={{fontSize:12,color:"#0D1B4B",fontWeight:600}}>{(i+1)+". "+short(ds)}</span>
                            {paidPill}
                          </div>
                        );
                        // Reprogrammed: original date, then "↳" each later date (green); "Pagada" only on the final one.
                        return (
                          <div key={i} style={{padding:"5px 0",borderBottom:"1px solid #EEF2FF"}}>
                            <span style={{fontSize:12,color:"#0D1B4B",fontWeight:600}}>{(i+1)+". "+short(chain[0])}</span>
                            {chain.slice(1).map((x,k)=>(
                              <div key={k} style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginTop:4,marginLeft:14+k*12,paddingLeft:8,borderLeft:"2px solid #A5D6A7"}}>
                                <span style={{fontSize:12,color:"#2E7D32",fontWeight:600}}>{"↳ "+short(x)}</span>
                                {k===chain.length-2&&paidPill}
                              </div>
                            ))}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <div style={{textAlign:"center",marginTop:16,fontSize:11,color:"#9BACCB",fontWeight:700,letterSpacing:1}}>izicoach</div>
                </div>
              </div>
              <div style={{display:"flex",gap:10,marginTop:12}}>
                <button onClick={()=>setShowComprobante(null)} style={{flex:1,padding:"13px",borderRadius:12,border:"none",background:"rgba(255,255,255,0.2)",color:"#fff",cursor:"pointer",fontSize:14,fontWeight:700}}>Cerrar</button>
                <button onClick={handleShare} style={{flex:2,padding:"13px",borderRadius:12,border:"none",background:"linear-gradient(135deg,#2E7D32,#65CE5A)",color:"#fff",cursor:"pointer",fontSize:14,fontWeight:800,display:"flex",alignItems:"center",justifyContent:"center",gap:8}}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12v8a2 2 0 002 2h12a2 2 0 002-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg>
                  Compartir
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {showAtt&&(
        <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:999,display:"flex",flexDirection:"column",background:C.bg}}>
          <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"calc(14px + var(--safe-top)) 16px 14px",display:"flex",alignItems:"center",gap:12,flexShrink:0}}>
            <button onClick={()=>setShowAtt(false)} style={{background:C.whiteA,border:"none",borderRadius:"50%",width:32,height:32,cursor:"pointer",color:C.white,fontSize:20,display:"flex",alignItems:"center",justifyContent:"center"}}>{"‹"}</button>
            <div style={{flex:1}}><div style={{fontWeight:800,fontSize:16,color:C.white}}>Registro de Asistencia</div><div style={{fontSize:12,color:C.muted}}>{s.name}</div></div>
            {attReport.total>0&&(<>
            <button onClick={attExport.download} disabled={attExport.busy} aria-label="Descargar" title="Descargar" style={{background:C.whiteA,border:"none",borderRadius:"50%",width:36,height:36,cursor:attExport.busy?"default":"pointer",opacity:attExport.busy?0.6:1,color:C.white,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            </button>
              <button onClick={()=>setShowAttReport(true)} aria-label="Compartir" title="Compartir" style={{background:C.whiteA,border:"none",borderRadius:"50%",width:36,height:36,cursor:"pointer",color:C.white,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12v8a2 2 0 002 2h12a2 2 0 002-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg>
              </button>
            </>)}
          </div>
          {attExport.error&&!showAttReport&&<div style={{background:"#FFF0F0",color:"#C62828",fontSize:12,fontWeight:600,padding:"8px 16px",textAlign:"center"}}>{attExport.error}</div>}
          <div style={{flex:1,overflowY:"auto",padding:16}}>
            {attLogs.length===0?(
              <div style={{textAlign:"center",padding:"40px 0"}}><div style={{fontSize:36,marginBottom:8}}>📋</div><div style={{color:C.mutedDark,fontSize:14}}>Sin registros de asistencia aún</div></div>
            ):(
              <div>
                <div style={{background:C.blueL,borderRadius:12,padding:"12px 16px",marginBottom:16,display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                  <div style={{fontSize:13,color:C.blue2,fontWeight:700}}>Total clases asistidas</div>
                  <div style={{fontSize:28,fontWeight:800,color:C.blue2}}>{attLogs.length}</div>
                </div>
                {Object.entries(byMonth).map(([month,entries])=>(
                  <div key={month} style={{marginBottom:20}}>
                    <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:10}}>
                      <span style={{background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",color:C.white,padding:"4px 14px",borderRadius:20,fontSize:12,fontWeight:700}}>{month}</span>
                      <span style={{fontSize:12,color:C.mutedDark}}>{entries.length+" clase"+(entries.length>1?"s":"")}</span>
                    </div>
                    {entries.map((e,i)=>(
                      <WhiteCard key={i} style={{marginBottom:8,padding:"12px 14px"}}>
                        <div style={{display:"flex",alignItems:"center",gap:12}}>
                          <div style={{width:44,height:44,borderRadius:12,background:e.status==="pausada"?"#FFF3E0":e.status==="cancelada"?"#FFF0F0":C.blueL,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                            <div style={{fontSize:18,fontWeight:800,color:C.blue2,lineHeight:1}}>{e.dayNum}</div>
                            <div style={{fontSize:9,color:C.mutedDark,fontWeight:600}}>{e.day.slice(0,3).toUpperCase()}</div>
                          </div>
                          <div style={{flex:1}}>
                            <div style={{fontWeight:700,fontSize:14,color:C.text}}>{e.className}</div>
                            <div style={{fontSize:12,color:C.mutedDark}}>{e.day+" "+e.dayNum+" de "+e.month}</div>
                          </div>
                          <div style={{textAlign:"right"}}>
                            <div style={{fontSize:12,fontWeight:600,color:C.blue2}}>{e.time}</div>
                            <span style={{fontSize:10,padding:"2px 6px",borderRadius:10,background:(ATT_STATUS_LABEL[e.status]||ATT_STATUS_LABEL.presente).bg,color:(ATT_STATUS_LABEL[e.status]||ATT_STATUS_LABEL.presente).color,fontWeight:700}}>{(ATT_STATUS_LABEL[e.status]||ATT_STATUS_LABEL.presente).short}</span>
                          </div>
                        </div>
                      </WhiteCard>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </div>
          {showAttReport&&<AttendanceReceiptModal studentName={s.name} report={attReport} busy={attExport.busy} error={attExport.error} onShare={attExport.share} onClose={()=>setShowAttReport(false)}/>}
        </div>
      )}
    </>
  );
}

function PaymentsTab({ students, onUpdate, classes, addIncome, packages=[], sendNotification, onAttendance, families=[], expenses=[], onVoidMensualPayment, onRecordMensualPayment, onSaveMensualAmount, isStudentActiveNow, releaseRenewal, fusedRepair }) {
  const [search,setSearch]=useState("");
  const [filter,setFilter]=useState("none");
  const [collapsedFamilies,setCollapsedFamilies]=useState(new Set());
  // Central exclusion point: every card, search result, filter (Todos/En mora) and summary
  // stat/badge below derives from allList/list, so excluding inactive alumnos here — before any
  // of them are built — is enough to keep an inactive alumno from ever resurfacing in Cobros for
  // any reason (debt, pending mensualidad, active combo, search match, class membership).
  const allList=students.filter(s=>isStudentActive(s)&&classes.some(c=>c.students&&c.students.includes(s.id)));
  const uniqueClasses=[...new Set(classes.map(c=>c.title))].sort();
  let list=[...allList];
  if(search.trim()){
    const q=search.toLowerCase();
    list=list.filter(s=>
      s.name.toLowerCase().includes(q)||
      classes.some(c=>(c.students||[]).includes(s.id)&&c.title.toLowerCase().includes(q))
    );
  }
  list=list.sort((a,b)=>{
    const ra=getRem(a,classes);
    const rb=getRem(b,classes);
    const scoreA=ra===null?1:ra<0?-1:ra>0?0:1;
    const scoreB=rb===null?1:rb<0?-1:rb>0?0:1;
    if(scoreA!==scoreB) return scoreA-scoreB;
    if(ra!==null&&rb!==null) return ra-rb;
    return a.name.localeCompare(b.name);
  });
  if(filter==="mora") list=list.filter(s=>{
    if(s.suspended) return false;
    // Combo/Individual debt and Mensual debt evaluated independently — hasAnyDeuda,
    // not a single getRem() number that lets one domain hide the other.
    const clase=getClaseRem(s,classes);
    const mensualModerno=getMensualRem(s);
    if(clase!==null||mensualModerno!==null) return hasAnyDeuda(s,classes);
    const combo=getCombo(s);
    if(!combo) return false;
    const lastDate=combo.payDate||combo.date||TODAY_DATE;
    const lastPay=new Date(lastDate+"T12:00:00");
    const today=new Date(TODAY_DATE+"T12:00:00");
    const isPaid=combo.paid===true;
    const nextDue=isPaid?new Date(lastPay.getFullYear(),lastPay.getMonth()+1,lastPay.getDate()):lastPay;
    const diffDays=Math.floor((today-nextDue)/(1000*60*60*24))+1;
    return !isPaid||diffDays>0;
  });
  // Group the already-filtered/sorted list by family (visual grouping only; payment logic untouched)
  const usedFamilyIds=new Set();
  const familyGroups=[];
  (families||[]).forEach(fam=>{
    const members=list.filter(s=>s.familyId===fam.id).sort((a,b)=>(a.id===fam.responsible?.studentId?0:1)-(b.id===fam.responsible?.studentId?0:1));
    if(members.length>0){familyGroups.push({family:fam,members});members.forEach(m=>usedFamilyIds.add(m.id));}
  });
  const ungroupedList=list.filter(s=>!usedFamilyIds.has(s.id));

  // Summary stats. allList is already filtered to active-only students above, so the "Activos"
  // badge is simply its length — never re-filtered by the old s.status==="active" predicate,
  // which would have undercounted legacy students with no status field at all.
  const activeStudents=allList.length;
  const enMora=allList.filter(s=>{if(s.suspended)return false;const r=getRem(s,classes);return r!==null&&r<0;});
  const mensuales=allList.filter(s=>(s.combos||[]).some(c=>c.packType==="mensual")).length;
  const paquetes=allList.filter(s=>(s.combos||[]).some(c=>c.packType==="combo"&&c.total>1)).length;
  const individuales=allList.filter(s=>(s.combos||[]).some(c=>c.packType==="individual"||(c.total===1))).length;
  return (
    <div style={{flex:1,overflowY:"auto",padding:"0 16px",paddingBottom:"calc(120px + env(safe-area-inset-bottom, 34px))"}}>
      {allList.length>0&&(
        <div style={{display:"flex",flexWrap:"wrap",gap:6,marginBottom:12,marginTop:8}}>
          <span style={{fontSize:11,fontWeight:700,padding:"5px 10px",borderRadius:20,background:C.blueL,color:C.blue2}}>{activeStudents} Activos</span>
          {enMora.length>0&&<span style={{fontSize:11,fontWeight:700,padding:"5px 10px",borderRadius:20,background:"#FFEBEE",color:"#C62828"}}>{enMora.length} En mora</span>}
          {mensuales>0&&<span style={{fontSize:11,fontWeight:700,padding:"5px 10px",borderRadius:20,background:"#E8F5E9",color:"#2E7D32"}}>{mensuales} Mensuales</span>}
          {paquetes>0&&<span style={{fontSize:11,fontWeight:700,padding:"5px 10px",borderRadius:20,background:"#FFF3E0",color:"#E65100"}}>{paquetes} Paquetes</span>}
          {individuales>0&&<span style={{fontSize:11,fontWeight:700,padding:"5px 10px",borderRadius:20,background:"#F3E5F5",color:"#7B1FA2"}}>{individuales} Individuales</span>}
        </div>
      )}
      <div style={{position:"relative",marginBottom:12}}>
        <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Buscar alumno o grupo..." style={{width:"100%",padding:"11px 14px",borderRadius:12,border:"1.5px solid "+C.border,fontSize:14,boxSizing:"border-box",background:C.white,color:C.text,outline:"none"}}/>
        {search&&<button onClick={()=>setSearch("")} style={{position:"absolute",right:10,top:"50%",transform:"translateY(-50%)",background:"none",border:"none",cursor:"pointer",color:C.mutedDark,fontSize:18}}>×</button>}
        {search.trim().length>0&&(()=>{
          const q=search.toLowerCase();
          const studentSugg=allList.filter(s=>s.name.toLowerCase().includes(q)&&s.name.toLowerCase()!==q).slice(0,4);
          const classSugg=uniqueClasses.filter(c=>c.toLowerCase().includes(q)&&c.toLowerCase()!==q).slice(0,3);
          if(studentSugg.length===0&&classSugg.length===0) return null;
          return (
            <div style={{position:"absolute",top:"100%",left:0,right:0,background:C.white,borderRadius:12,border:"1.5px solid "+C.border,boxShadow:"0 8px 24px rgba(0,0,0,0.12)",zIndex:100,overflow:"hidden",marginTop:4}}>
              {studentSugg.map(s=>(
                <div key={s.id} onClick={()=>setSearch(s.name)} style={{display:"flex",alignItems:"center",gap:10,padding:"10px 14px",cursor:"pointer",borderBottom:"1px solid "+C.border}}>
                  <div style={{width:28,height:28,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:10,fontWeight:700,color:"#fff",flexShrink:0}}>{s.avatar}</div>
                  <span style={{fontSize:13,color:C.text,fontWeight:600}}>{s.name}</span>
                  <span style={{fontSize:11,color:C.mutedDark,marginLeft:"auto"}}>Alumno</span>
                </div>
              ))}
              {classSugg.map(cls=>(
                <div key={cls} onClick={()=>setSearch(cls)} style={{display:"flex",alignItems:"center",gap:10,padding:"10px 14px",cursor:"pointer",borderBottom:"1px solid "+C.border}}>
                  <div style={{width:28,height:28,borderRadius:"50%",background:"#EEF2FF",display:"flex",alignItems:"center",justifyContent:"center",fontSize:14,flexShrink:0}}>👥</div>
                  <span style={{fontSize:13,color:C.text,fontWeight:600}}>{cls}</span>
                  <span style={{fontSize:11,color:C.mutedDark,marginLeft:"auto"}}>Grupo</span>
                </div>
              ))}
            </div>
          );
        })()}
      </div>
      <div style={{display:"flex",gap:8,marginBottom:16}}>
        {[["none","Todos"],["mora","⚠️ En mora"]].map(([k,l])=>(
          <button key={k} onClick={()=>setFilter(k)} style={{padding:"7px 18px",borderRadius:20,border:"1.5px solid "+(filter===k?(k==="mora"?"#FFCDD2":C.blue2):C.border),cursor:"pointer",fontSize:13,fontWeight:600,background:filter===k?(k==="mora"?"#FFEBEE":C.blue2):C.white,color:filter===k?(k==="mora"?"#C62828":C.white):C.mutedDark}}>{l}</button>
        ))}
      </div>
      {list.length===0&&!search&&(
        <div style={{textAlign:"center",padding:"40px 20px",color:C.mutedDark}}>
          <div style={{fontSize:40,marginBottom:12}}>📋</div>
          <div style={{fontSize:15,fontWeight:700,color:C.text,marginBottom:8}}>No tenés clases creadas aún</div>
          <div style={{fontSize:13,marginBottom:16}}>Creá una clase y asigná alumnos para verlos acá</div>
          <button onClick={()=>document.dispatchEvent(new CustomEvent("izi-nav",{detail:"agenda"}))} style={{padding:"12px 24px",borderRadius:12,border:"none",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",color:"#fff",fontSize:14,cursor:"pointer",fontWeight:700}}>
            Ir a Agenda →
          </button>
        </div>
      )}
      {familyGroups.map(g=>{
        const isCollapsed=collapsedFamilies.has(g.family.id);
        return (
          <div key={"fh-"+g.family.id}>
            <WhiteCard style={{marginBottom:isCollapsed?10:6,background:"linear-gradient(135deg,#E8EDF8,#DDE3F0)",border:"1px solid #C5D0E6"}}>
              <div style={{display:"flex",alignItems:"center",gap:12}}>
                <div style={{width:44,height:44,borderRadius:"50%",background:"linear-gradient(135deg,#1565C0,#42A5F5)",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87"/><path d="M16 3.13a4 4 0 010 7.75"/></svg>
                </div>
                <div style={{flex:1,textAlign:"left"}}>
                  <div style={{fontWeight:800,fontSize:14,color:"#0D1B4B"}}>{g.family.name}</div>
                  {g.family.responsible?.name&&<div style={{fontSize:12,color:C.mutedDark,marginBottom:2}}>Representante: {g.family.responsible.name}</div>}
                  <div style={{fontSize:12,color:C.mutedDark,marginBottom:2}}>{g.members.length} miembro{g.members.length!==1?"s":""} ({g.members.map((m,i)=>i===g.members.length-1&&i>0?" y "+m.name:m.name).join(", ")})</div>
                </div>
                <button onClick={()=>setCollapsedFamilies(p=>{const n=new Set(p);if(n.has(g.family.id))n.delete(g.family.id);else n.add(g.family.id);return n;})} style={{background:"rgba(255,255,255,0.55)",border:"none",cursor:"pointer",padding:8,borderRadius:8,flexShrink:0,display:"flex"}}>
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#1565C0" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">{isCollapsed?<polyline points="6 9 12 15 18 9"/>:<polyline points="18 15 12 9 6 15"/>}</svg>
                </button>
              </div>
            </WhiteCard>
            {!isCollapsed&&g.members.map(s=>(
              <div key={s.id} style={{marginLeft:14,paddingLeft:12,borderLeft:"2px solid #C5D0E6",marginBottom:10}}>
                <PaymentCard releaseRenewal={releaseRenewal} fusedRepair={fusedRepair} student={s} onUpdate={onUpdate} classes={classes} addIncome={addIncome} packages={packages} sendNotification={sendNotification} onAttendance={onAttendance} expenses={expenses} onVoidMensualPayment={onVoidMensualPayment} onRecordMensualPayment={onRecordMensualPayment} onSaveMensualAmount={onSaveMensualAmount} isStudentActiveNow={isStudentActiveNow}/>
              </div>
            ))}
          </div>
        );
      })}
      {ungroupedList.map(s=><PaymentCard key={s.id} releaseRenewal={releaseRenewal} fusedRepair={fusedRepair} student={s} onUpdate={onUpdate} classes={classes} addIncome={addIncome} packages={packages} sendNotification={sendNotification} onAttendance={onAttendance} expenses={expenses} onVoidMensualPayment={onVoidMensualPayment} onRecordMensualPayment={onRecordMensualPayment} onSaveMensualAmount={onSaveMensualAmount} isStudentActiveNow={isStudentActiveNow}/>)}
    </div>
  );
}

// INFORME DE COBRO — read-only view of the Cobros export rows (buildCobrosExportRows) plus the .xlsx
// built from the very same snapshot. The file is generated once when the screen opens, so Exportar /
// Compartir hand over exactly what is on screen, and the share call runs straight from the tap (iOS
// only opens the share sheet from the user gesture itself, not after an async build).
const argbToHex=(argb)=>"#"+argb.slice(2);
function CobrosReportScreen({ rows, onClose }) {
  const [report]=useState(()=>({groups:groupCobrosReportRows(rows),dateLabel:formatDateDDMMYYYY(TODAY_DATE),fileName:cobrosReportFileName(TODAY_DATE)}));
  const [file,setFile]=useState(null);
  const [failed,setFailed]=useState(false);
  const [canShareFile,setCanShareFile]=useState(false);
  useEffect(()=>{
    let alive=true;
    buildCobrosReportXlsx({groups:report.groups,columns:COBROS_EXPORT_COLUMNS,dateLabel:report.dateLabel}).then(buf=>{
      if(!alive) return;
      const blob=new Blob([buf],{type:XLSX_MIME});
      setFile(blob);
      // navigator.share alone doesn't mean files can be shared — ask canShare with the real file.
      let ok=false;
      try{ ok=!!(navigator.share&&navigator.canShare&&navigator.canShare({files:[new File([blob],report.fileName,{type:XLSX_MIME})]})); }catch{ ok=false; }
      setCanShareFile(ok);
    }).catch(()=>{ if(alive) setFailed(true); });
    return ()=>{alive=false;};
  },[report]);
  const download=()=>{ if(file) saveAttendanceBlob(file,report.fileName); };
  const share=async()=>{
    if(!file) return;
    try{
      await navigator.share({files:[new File([file],report.fileName,{type:XLSX_MIME})],title:"Informe de cobro"});
    }catch(e){
      if(e&&e.name==="AbortError") return; // user dismissed the native sheet — not an error
      download();
    }
  };
  const groupBg=COBROS_REPORT_COLORS.groupBg.map(argbToHex);
  const cellS={padding:"7px 10px",textAlign:"left",verticalAlign:"top"};
  const btnS={flex:1,padding:"14px",borderRadius:14,cursor:file?"pointer":"default",fontSize:15,fontWeight:800,opacity:file?1:0.6};
  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:999,display:"flex",flexDirection:"column",background:C.bg}}>
      <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"calc(14px + var(--safe-top)) 16px 14px",display:"flex",alignItems:"center",gap:12,flexShrink:0}}>
        <button onClick={onClose} style={{background:C.whiteA,border:"none",borderRadius:"50%",width:32,height:32,cursor:"pointer",color:C.white,fontSize:20,display:"flex",alignItems:"center",justifyContent:"center"}}>{"‹"}</button>
        <div style={{flex:1}}><div style={{fontWeight:800,fontSize:16,color:C.white}}>INFORME DE COBRO</div><div style={{fontSize:12,color:C.muted}}>{report.dateLabel}</div></div>
      </div>
      <div style={{flex:1,minHeight:0,overflow:"auto",WebkitOverflowScrolling:"touch",background:C.white}}>
        {report.groups.length===0?(
          <div style={{textAlign:"center",padding:"40px 20px",color:C.mutedDark,fontSize:13}}>No hay cobros para mostrar</div>
        ):(
          <table style={{borderCollapse:"separate",borderSpacing:0,fontSize:12,whiteSpace:"nowrap",color:C.text,minWidth:"100%"}}>
            <thead>
              <tr>
                {COBROS_EXPORT_COLUMNS.map((col,i)=>(
                  <th key={col} style={{...cellS,position:"sticky",top:0,left:i===0?0:undefined,zIndex:i===0?3:2,background:C.blue,color:C.white,fontWeight:700}}>{col}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {report.groups.map((g,gi)=>g.rows.map((r,ri)=>(
                <tr key={String(g.studentId)+"-"+gi+"-"+ri}>
                  {COBROS_EXPORT_COLUMNS.map((col,i)=>{
                    const v=r[col];
                    const base={...cellS,background:groupBg[gi%2],borderTop:ri===0&&gi>0?"2px solid "+C.white:"none"};
                    if(i===0) return (
                      <td key={col} style={{...base,position:"sticky",left:0,zIndex:1,fontWeight:700,whiteSpace:"normal",minWidth:96,maxWidth:132,overflowWrap:"anywhere",borderRight:"1px solid "+C.border}}>{ri===0?g.name:""}</td>
                    );
                    if(col==="Estado"){ const c=cobrosEstadoColor(v); return <td key={col} style={{...base,fontWeight:700,color:c?argbToHex(c):C.text}}>{v}</td>; }
                    if(col==="Monto") return <td key={col} style={{...base,textAlign:"right"}}>{typeof v==="number"?formatNum(v,getCUR()):v}</td>;
                    return <td key={col} style={{...base,textAlign:typeof v==="number"?"right":"left"}}>{v}</td>;
                  })}
                </tr>
              )))}
            </tbody>
          </table>
        )}
      </div>
      <div style={{flexShrink:0,padding:"12px 16px calc(12px + var(--safe-bottom))",background:C.white,borderTop:"1px solid "+C.border}}>
        {failed&&<div role="alert" style={{color:"#C62828",fontSize:12,fontWeight:700,textAlign:"center",marginBottom:8}}>No se pudo generar el Excel. Cerrá el informe y volvé a intentar.</div>}
        <div style={{display:"flex",gap:10}}>
          <button onClick={download} disabled={!file} style={{...btnS,border:"none",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",color:C.white}}>{file?"Exportar Excel":failed?"Exportar Excel":"Preparando…"}</button>
          {canShareFile&&<button onClick={share} disabled={!file} style={{...btnS,border:"1.5px solid "+C.border,background:C.white,color:C.blue2}}>Compartir</button>}
        </div>
      </div>
    </div>
  );
}

function Finances({ students, classes, initialTab="payments", onUpdate, expenses=[], setExpenses, addIncome, packages=[], sendNotification, onAttendance, families=[], onVoidMensualPayment, onRecordMensualPayment, onSaveMensualAmount, onEditLinkedMensualIncome, isStudentActiveNow, releaseRenewal, fusedRepair }) {
  const [tab,setTab]=useState(initialTab);
  const [reportRows,setReportRows]=useState(null);
  const [selMonth,setSelMonth]=useState((()=>{const d=new Date();return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0");})());
  const [finView,setFinView]=useState("mensual");
  const [showMovModal,setShowMovModal]=useState(null);
  const [movCat,setMovCat]=useState(""); const [movAmount,setMovAmount]=useState(""); const [movDate,setMovDate]=useState("");
  const [editMovId,setEditMovId]=useState(null);
  const [showCatModal,setShowCatModal]=useState(false);
  const [customCats,setCustomCats]=useState([
    {id:1,name:"Canchas",type:"gasto"},{id:2,name:"Equipamiento",type:"gasto"},
    {id:3,name:"Transporte",type:"gasto"},{id:4,name:"Cobros clases",type:"ingreso"},
  ]);
  const [newCatName,setNewCatName]=useState(""); const [newCatType,setNewCatType]=useState("gasto");
  const barC=[C.blue2,C.blue3,"#5C6BC0","#26C6DA"];
  const monthFiltered=expenses.filter(e=>e.date.startsWith(selMonth));
  // A voided movement (Anular pago) stays in monthFiltered — it must still show in the list,
  // labeled Anulado — but never contributes to a total anywhere in this screen.
  const income=monthFiltered.filter(e=>e.type==="ingreso"&&countsInFinancialTotals(e)).reduce((a,b)=>a+b.amount,0);
  const exp=monthFiltered.filter(e=>e.type==="gasto"&&countsInFinancialTotals(e)).reduce((a,b)=>a+b.amount,0);
  const cats=[...new Set(monthFiltered.filter(e=>e.type==="gasto").map(e=>e.category))];
  const [yr,mn]=selMonth.split("-").map(Number);
  const monthLabel=MONTHS[mn-1]+" "+yr;
  const prevMonth=()=>{const d=new Date(yr,mn-2,1);setSelMonth(d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0"));};
  const nextMonth=()=>{const d=new Date(yr,mn,1);setSelMonth(d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0"));};
  return (
    <div style={{flex:1,overflowY:"auto",background:C.bg}}>
      <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"16px 16px 20px",flexShrink:0}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <div>
            <div style={{fontSize:18,fontWeight:800,color:C.white}}>{initialTab==="payments"?"Cobros":"Finanzas"}</div>
            <div style={{fontSize:13,color:C.muted,marginTop:4}}>{initialTab==="payments"?"Estado de cobros por alumno":"Resumen financiero del mes"}</div>
          </div>
          {initialTab==="payments"&&<button onClick={()=>{
            // INFORME DE COBRO: a snapshot of exactly the rows the export always produced
            // (buildCobrosExportRows — same active-student filter and visible obligations as the Cobros
            // list). The report screen and its .xlsx both read this one snapshot.
            setReportRows(buildCobrosExportRows(students,classes));
          }} style={{padding:"10px 16px",borderRadius:12,border:"none",background:"rgba(255,255,255,0.2)",color:C.white,fontSize:12,cursor:"pointer",fontWeight:700,display:"flex",alignItems:"center",gap:6}}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            Informe
          </button>}
        </div>
      </div>
      {reportRows&&<CobrosReportScreen rows={reportRows} onClose={()=>setReportRows(null)}/>}
      <div style={{padding:"16px",marginTop:-8}}>
        {tab==="payments"&&<PaymentsTab releaseRenewal={releaseRenewal} fusedRepair={fusedRepair} students={students} onUpdate={onUpdate} classes={classes} addIncome={addIncome} packages={packages} sendNotification={sendNotification} onAttendance={onAttendance} families={families} expenses={expenses} onVoidMensualPayment={onVoidMensualPayment} onRecordMensualPayment={onRecordMensualPayment} onSaveMensualAmount={onSaveMensualAmount} isStudentActiveNow={isStudentActiveNow}/>}
        {tab==="expenses"&&(
          <div>
            {/* Stats badges */}
            {(()=>{
              const cr=classes.filter(c=>c.date&&c.date.startsWith(selMonth)&&c.date<=TODAY_DATE&&!c.paused&&!c.cancelled).length;
              const ic=expenses.filter(e=>e.date&&e.date.startsWith(selMonth)&&e.type==="ingreso"&&countsInFinancialTotals(e)).reduce((a,b)=>a+b.amount,0);
              const pc=students.reduce((sum,s)=>{
                const combos=(s.combos||[]).filter(c=>c.total>0||(c.packType&&c.packType!=="mensual"));
                return sum+combos.reduce((s2,c)=>{
                  const paidCount=c.paidCount!==undefined?c.paidCount:(c.paid?c.total:0);
                  // Safe class deletion: unpaid slots of deleted dates are never debt.
                  const unpaid=Math.max(0,(c.total||0)-paidCount-deletedSlotCounts(s,c,classes).unpaid);
                  if(unpaid<=0) return s2;
                  const perClass=c.total>0?(c.amount||0)/c.total:0;
                  return s2+Math.round(unpaid*perClass);
                },0);
              },0);
              const aa=filterActiveStudents(students).length;
              const cu="₡";
              return (<div style={{display:"flex",flexWrap:"wrap",gap:6,marginBottom:12}}>
                <span style={{fontSize:11,fontWeight:700,padding:"5px 10px",borderRadius:20,background:C.blueL,color:C.blue2}}>{cr} Clases este mes</span>
                <span style={{fontSize:11,fontWeight:700,padding:"5px 10px",borderRadius:20,background:"#E8F5E9",color:"#2E7D32"}}>{cu}{ic.toLocaleString()} Cobrado</span>
                {pc>0&&<span style={{fontSize:11,fontWeight:700,padding:"5px 10px",borderRadius:20,background:"#FFEBEE",color:"#C62828"}}>{cu}{pc.toLocaleString()} Pendiente</span>}
                <span style={{fontSize:11,fontWeight:700,padding:"5px 10px",borderRadius:20,background:"#F3E5F5",color:"#7B1FA2"}}>{aa} Alumnos</span>
              </div>);
            })()}
            <div style={{display:"flex",gap:8,marginBottom:12}}>
              <button onClick={()=>setFinView("mensual")} style={{flex:1,padding:"10px",borderRadius:12,border:finView==="mensual"?"2px solid "+C.blue2:"2px solid "+C.border,background:finView==="mensual"?C.blueL:C.white,color:finView==="mensual"?C.blue2:C.mutedDark,fontSize:13,fontWeight:700,cursor:"pointer"}}>Vista Mensual</button>
              <button onClick={()=>setFinView("anual")} style={{flex:1,padding:"10px",borderRadius:12,border:finView==="anual"?"2px solid "+C.blue2:"2px solid "+C.border,background:finView==="anual"?C.blueL:C.white,color:finView==="anual"?C.blue2:C.mutedDark,fontSize:13,fontWeight:700,cursor:"pointer"}}>Vista Anual</button>
            </div>
            {finView==="anual"&&(()=>{
              const year=parseInt(selMonth.split("-")[0]);
              const ms=["Ene","Feb","Mar","Abr","May","Jun","Jul","Ago","Sep","Oct","Nov","Dic"];
              const md=ms.map((m,mi)=>{const pf=year+"-"+String(mi+1).padStart(2,"0");const ig=expenses.filter(e=>e.date&&e.date.startsWith(pf)&&e.type==="ingreso"&&countsInFinancialTotals(e)).reduce((a,b)=>a+b.amount,0);const gs=expenses.filter(e=>e.date&&e.date.startsWith(pf)&&e.type==="gasto"&&countsInFinancialTotals(e)).reduce((a,b)=>a+b.amount,0);return{month:m,ing:ig,gas:gs,bal:ig-gs};});
              const ti=md.reduce((a,b)=>a+b.ing,0);const tg=md.reduce((a,b)=>a+b.gas,0);const cu="₡";const mx=Math.max(...md.map(d=>Math.max(d.ing,d.gas)),1);
              return (<div>
                <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",background:C.white,borderRadius:14,padding:"12px 16px",marginBottom:14,border:"1px solid "+C.border}}>
                  <button onClick={()=>setSelMonth((year-1)+"-01")} style={{background:C.blueL,border:"none",borderRadius:10,width:34,height:34,cursor:"pointer",color:C.blue2,fontWeight:800,fontSize:18,display:"flex",alignItems:"center",justifyContent:"center"}}>{"‹"}</button>
                  <div style={{fontSize:18,fontWeight:800,color:C.text}}>{year}</div>
                  <button onClick={()=>setSelMonth((year+1)+"-01")} style={{background:C.blueL,border:"none",borderRadius:10,width:34,height:34,cursor:"pointer",color:C.blue2,fontWeight:800,fontSize:18,display:"flex",alignItems:"center",justifyContent:"center"}}>{"›"}</button>
                </div>
                <div style={{background:C.white,borderRadius:14,padding:"16px 12px",marginBottom:14,border:"1px solid "+C.border}}>
                  <div style={{display:"flex",justifyContent:"flex-end",gap:12,marginBottom:12}}>
                    <span style={{fontSize:10,fontWeight:700,display:"flex",alignItems:"center",gap:4}}><div style={{width:8,height:8,borderRadius:2,background:"#52C048"}}></div>Ingresos</span>
                    <span style={{fontSize:10,fontWeight:700,display:"flex",alignItems:"center",gap:4}}><div style={{width:8,height:8,borderRadius:2,background:"#E53935"}}></div>Gastos</span>
                  </div>
                  <div style={{display:"flex",alignItems:"flex-end",gap:4,height:120}}>
                    {md.map((d,i)=>(<div key={i} style={{flex:1,display:"flex",flexDirection:"column",alignItems:"center",gap:2}}><div style={{width:"100%",display:"flex",gap:1,alignItems:"flex-end",height:100}}><div style={{flex:1,background:"#52C048",borderRadius:"3px 3px 0 0",height:Math.max(2,d.ing/mx*100)}}></div><div style={{flex:1,background:"#E53935",borderRadius:"3px 3px 0 0",height:Math.max(d.gas>0?2:0,d.gas/mx*100)}}></div></div><span style={{fontSize:8,fontWeight:700,color:C.mutedDark}}>{d.month}</span></div>))}
                  </div>
                </div>
                <div style={{background:C.white,borderRadius:14,padding:"14px",marginBottom:14,border:"1px solid "+C.border}}>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr 1fr",gap:4,marginBottom:8}}>
                    <span style={{fontSize:10,fontWeight:700,color:C.mutedDark}}>Mes</span><span style={{fontSize:10,fontWeight:700,color:"#2E7D32",textAlign:"right"}}>Ingresos</span><span style={{fontSize:10,fontWeight:700,color:"#C62828",textAlign:"right"}}>Gastos</span><span style={{fontSize:10,fontWeight:700,color:C.blue2,textAlign:"right"}}>Balance</span>
                  </div>
                  {md.map((d,i)=>(<div key={i} onClick={()=>{setSelMonth(year+"-"+String(i+1).padStart(2,"0"));setFinView("mensual");}} style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr 1fr",gap:4,padding:"8px 0",borderTop:"1px solid "+C.border,cursor:"pointer"}}>
                    <span style={{fontSize:12,fontWeight:600,color:C.text}}>{d.month}</span>
                    <span style={{fontSize:12,fontWeight:600,color:"#2E7D32",textAlign:"right"}}>{d.ing>0?cu+d.ing.toLocaleString():"-"}</span>
                    <span style={{fontSize:12,fontWeight:600,color:"#C62828",textAlign:"right"}}>{d.gas>0?cu+d.gas.toLocaleString():"-"}</span>
                    <span style={{fontSize:12,fontWeight:700,color:d.bal>=0?"#2E7D32":"#C62828",textAlign:"right"}}>{d.bal!==0?cu+d.bal.toLocaleString():"-"}</span>
                  </div>))}
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr 1fr",gap:4,padding:"10px 0",borderTop:"2px solid "+C.text}}>
                    <span style={{fontSize:12,fontWeight:800,color:C.text}}>Total</span>
                    <span style={{fontSize:12,fontWeight:800,color:"#2E7D32",textAlign:"right"}}>{cu}{ti.toLocaleString()}</span>
                    <span style={{fontSize:12,fontWeight:800,color:"#C62828",textAlign:"right"}}>{cu}{tg.toLocaleString()}</span>
                    <span style={{fontSize:12,fontWeight:800,color:ti-tg>=0?"#2E7D32":"#C62828",textAlign:"right"}}>{cu}{(ti-tg).toLocaleString()}</span>
                  </div>
                </div>
              </div>);
            })()}
            {finView==="mensual"&&(
            <div>
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",background:C.white,borderRadius:14,padding:"12px 16px",marginBottom:14,border:"1px solid "+C.border}}>
              <button onClick={prevMonth} style={{background:C.blueL,border:"none",borderRadius:10,width:34,height:34,cursor:"pointer",color:C.blue2,fontWeight:800,fontSize:18,display:"flex",alignItems:"center",justifyContent:"center"}}>{"‹"}</button>
              <div style={{textAlign:"center"}}>
                <div style={{fontSize:16,fontWeight:800,color:C.text}}>{monthLabel}</div>
                <div style={{fontSize:11,color:C.mutedDark}}>{monthFiltered.length+" movimiento"+(monthFiltered.length!==1?"s":"")}</div>
              </div>
              <button onClick={nextMonth} style={{background:C.blueL,border:"none",borderRadius:10,width:34,height:34,cursor:"pointer",color:C.blue2,fontWeight:800,fontSize:18,display:"flex",alignItems:"center",justifyContent:"center"}}>{"›"}</button>
            </div>
            {/* Always show the 3 boxes */}
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:14}}>
              <div style={{background:"linear-gradient(135deg,#52C048,#65CE5A)",borderRadius:14,padding:14}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:4}}>
                  <div style={{fontSize:11,color:"rgba(255,255,255,0.8)"}}>INGRESOS</div>
                  <button onClick={()=>{setShowMovModal("ingreso");setMovCat("");setMovAmount("");setMovDate("");}} style={{width:24,height:24,borderRadius:"50%",background:"rgba(255,255,255,0.25)",border:"none",cursor:"pointer",color:"#fff",fontSize:18,fontWeight:800,display:"flex",alignItems:"center",justifyContent:"center",lineHeight:1}}>+</button>
                </div>
                <div style={{fontSize:income>0?20:13,fontWeight:800,color:C.white}}>{income>0?fmtMoneyShort(income):"Sin ingresos aún"}</div>
              </div>
              <div style={{background:"linear-gradient(135deg,#E53935,#EF5350)",borderRadius:14,padding:14}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:4}}>
                  <div style={{fontSize:11,color:"rgba(255,255,255,0.8)"}}>GASTOS</div>
                  <button onClick={()=>{setShowMovModal("gasto");setMovCat("");setMovAmount("");setMovDate("");}} style={{width:24,height:24,borderRadius:"50%",background:"rgba(255,255,255,0.25)",border:"none",cursor:"pointer",color:"#fff",fontSize:18,fontWeight:800,display:"flex",alignItems:"center",justifyContent:"center",lineHeight:1}}>+</button>
                </div>
                <div style={{fontSize:exp>0?20:13,fontWeight:800,color:C.white}}>{exp>0?fmtMoneyShort(exp):"Sin gastos aún"}</div>
              </div>
            </div>
            <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",borderRadius:14,padding:14,marginBottom:14}}>
              <div style={{fontSize:12,color:C.muted}}>{"Balance neto — "+monthLabel}</div>
              <div style={{fontSize:income>0||exp>0?26:14,fontWeight:800,color:C.white}}>{income>0||exp>0?fmtMoneyShort(income-exp):"Sin movimientos aún"}</div>
            </div>
            {monthFiltered.length===0?(
              <div style={{textAlign:"center",padding:"24px 0",color:C.mutedDark,fontSize:13}}>
                <div style={{fontSize:32,marginBottom:8}}>📊</div>
                Sin movimientos en {monthLabel}. Usá los botones + para agregar.
              </div>
            ):cats.length>0&&(()=>{
                  const COLORS=[C.blue2,"#26C6DA","#5C6BC0","#43A047","#FF7043","#AB47BC"];
                  const catData=cats.map((cat,i)=>{
                    const v=monthFiltered.filter(e=>e.category===cat&&e.type==="gasto").reduce((a,b)=>a+b.amount,0);
                    const pct=exp>0?Math.round(v/exp*100):0;
                    return {cat,v,pct,color:COLORS[i%COLORS.length]};
                  });
                  // Build SVG pie
                  const cx=90,cy=90,r=75;
                  let startAngle=-90;
                  const slices=catData.map(d=>{
                    const angle=(d.pct/100)*360;
                    const endAngle=startAngle+angle;
                    const large=angle>180?1:0;
                    const s=startAngle*Math.PI/180;
                    const e=endAngle*Math.PI/180;
                    const x1=cx+r*Math.cos(s); const y1=cy+r*Math.sin(s);
                    const x2=cx+r*Math.cos(e); const y2=cy+r*Math.sin(e);
                    const path=`M${cx},${cy} L${x1},${y1} A${r},${r} 0 ${large},1 ${x2},${y2} Z`;
                    const mid=(startAngle+angle/2)*Math.PI/180;
                    startAngle=endAngle;
                    return {...d,path,mid};
                  });
                  return (
                    <WhiteCard style={{marginBottom:14}}>
                      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:12}}>
                        <div style={{fontSize:13,fontWeight:700,color:C.text}}>Desglose de gastos</div>
                        <button onClick={()=>setShowCatModal(true)} style={{padding:"5px 12px",borderRadius:20,border:"1.5px solid "+C.blue2,background:C.blueL,color:C.blue2,fontSize:11,cursor:"pointer",fontWeight:700}}>⚙ Categorías</button>
                      </div>
                      {exp>0?(
                        <div style={{display:"flex",alignItems:"center",gap:16}}>
                          {/* Pie chart */}
                          <svg width="180" height="180" viewBox="0 0 180 180" style={{flexShrink:0}}>
                            {catData.length===1?(
                              <circle cx={cx} cy={cy} r={r} fill={catData[0].color}/>
                            ):(
                              slices.map((s,i)=>(
                                <path key={i} d={s.path} fill={s.color} stroke="#fff" strokeWidth="2"/>
                              ))
                            )}
                            <circle cx={cx} cy={cy} r={38} fill="#fff"/>
                            <text x={cx} y={cy-6} textAnchor="middle" fontSize="11" fontWeight="700" fill={C.mutedDark}>GASTOS</text>
                            <text x={cx} y={cy+10} textAnchor="middle" fontSize="13" fontWeight="800" fill={C.text}>{fmtMoneyShort(exp)}</text>
                          </svg>
                          {/* Legend */}
                          <div style={{flex:1}}>
                            {catData.map((d,i)=>(
                              <div key={i} style={{display:"flex",alignItems:"center",gap:8,marginBottom:8}}>
                                <div style={{width:10,height:10,borderRadius:2,background:d.color,flexShrink:0}}></div>
                                <div style={{flex:1}}>
                                  <div style={{fontSize:12,fontWeight:600,color:C.text}}>{d.cat}</div>
                                  <div style={{fontSize:11,color:C.mutedDark}}>{fmtMoneyShort(d.v)+" · "+d.pct+"%"}</div>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      ):(
                        <div style={{textAlign:"center",padding:"20px 0",color:C.mutedDark,fontSize:13}}>Sin gastos este mes</div>
                      )}
                    </WhiteCard>
                  );
                })()}
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10,marginTop:6}}>
                  <div style={{fontSize:13,fontWeight:700,color:C.text}}>Movimientos</div>
                  <button onClick={()=>{
                    const [yr2,mn2]=selMonth.split("-").map(Number);
                    const mNames=["Enero","Febrero","Marzo","Abril","Mayo","Junio","Julio","Agosto","Septiembre","Octubre","Noviembre","Diciembre"];
                    const selMonthLabel=mNames[mn2-1]+" "+yr2;
                    let csv="Fecha,Tipo,Categoría,Nota,Monto\n";
                    const sorted2=[...monthFiltered].sort((a,b)=>b.date.localeCompare(a.date));
                    sorted2.forEach(e=>{
                      csv+='"'+e.date+'","'+(e.type==="ingreso"?"Ingreso":"Gasto")+'","'+(e.category||"")+'","'+(e.note||"").replace(/"/g,"'")+'",'+e.amount+'\n';
                    });
                    const inc2=monthFiltered.filter(e=>e.type==="ingreso"&&countsInFinancialTotals(e)).reduce((a,e)=>a+e.amount,0);
                    const exp2=monthFiltered.filter(e=>e.type==="gasto"&&countsInFinancialTotals(e)).reduce((a,e)=>a+e.amount,0);
                    csv+='\n"","","","Total Ingresos",'+inc2+'\n';
                    csv+='"","","","Total Gastos",'+exp2+'\n';
                    csv+='"","","","Balance Neto",'+(inc2-exp2)+'\n';
                    const blob=new Blob(["\uFEFF"+csv],{type:"text/csv;charset=utf-8;"});
                    const url=URL.createObjectURL(blob);
                    const a=document.createElement("a");
                    a.href=url;
                    a.download="Movimientos "+selMonthLabel+".csv";
                    a.click();
                    URL.revokeObjectURL(url);
                  }} style={{display:"flex",alignItems:"center",gap:6,padding:"6px 12px",borderRadius:10,border:"1px solid "+C.border,background:C.white,cursor:"pointer",fontSize:12,color:C.blue2,fontWeight:700}}>
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke={C.blue2} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                    Exportar
                  </button>
                </div>
                {[...monthFiltered].sort((a,b)=>b.date.localeCompare(a.date)).map(e=>(
                  <WhiteCard key={e.id} style={{marginBottom:8,opacity:e.voided?0.6:1}}>
                    <div style={{display:"flex",alignItems:"center",gap:12}}>
                      <div style={{width:40,height:40,borderRadius:12,background:e.type==="ingreso"?"linear-gradient(135deg,#52C048,#65CE5A)":"linear-gradient(135deg,#E53935,#EF5350)",display:"flex",alignItems:"center",justifyContent:"center",fontSize:18,color:C.white,flexShrink:0}}>{e.type==="ingreso"?"↑":"↓"}</div>
                      {/* A movement from Cobros carries the alumno in `note`: Nombre (bold) · Fecha · Motivo.
                          A manual movement has no alumno — it keeps its category as the title. */}
                      {e.note?(
                        <div style={{flex:1}}>
                          <div style={{fontSize:14,fontWeight:800,color:C.text}}>{e.note}</div>
                          <div style={{fontSize:11,color:C.mutedDark}}>{e.date}{e.detail?" · "+e.detail:""}</div>
                        </div>
                      ):(
                        <div style={{flex:1}}>
                          <div style={{fontSize:14,fontWeight:700,color:C.text}}>{e.category}</div>
                          <div style={{fontSize:11,color:C.mutedDark}}>{e.date}{e.detail?" · "+e.detail:""}</div>
                        </div>
                      )}
                      <div style={{fontWeight:800,color:e.type==="ingreso"?"#2E7D32":"#C62828",fontSize:14,marginRight:8,textDecoration:e.voided?"line-through":"none"}}>{(e.type==="ingreso"?"+":"-")+fmtMoneyShort(e.amount)}</div>
                      {e.voided?(
                        <span style={{fontSize:10,fontWeight:700,padding:"4px 10px",borderRadius:20,background:"#F5F5F5",color:"#757575",whiteSpace:"nowrap"}}>Anulado</span>
                      ):(
                      <div style={{display:"flex",gap:4}}>
                        <button onClick={()=>{
                          setShowMovModal(e.type);
                          setMovCat(e.category);
                          setMovAmount(String(e.amount));
                          setMovDate(e.date);
                          setEditMovId(e.id);
                        }} style={{width:30,height:30,borderRadius:8,border:"none",background:C.blueL,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke={C.blue2} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                        </button>
                        <button onClick={()=>{
                          // A mensual income linked to its mensualidad (pagoLinkId) is never hard-deleted —
                          // that would leave a paid month without its income. It is voided via Anular Pago.
                          if(e.pagoLinkId){alert("Este ingreso corresponde a un pago mensual. Gestionalo con \"Anular Pago\" en Detalles de Pagos.");return;}
                          setExpenses(p=>p.filter(x=>x.id!==e.id));
                        }} style={{width:30,height:30,borderRadius:8,border:"none",background:"#FFEBEE",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#C62828" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
                        </button>
                      </div>
                      )}
                    </div>
                  </WhiteCard>
                ))}
          </div>
        )}
            </div>
            )}
      </div>
      {showCatModal&&(
        <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.55)",zIndex:999,display:"flex",alignItems:"flex-end"}}>
          <div style={{background:C.white,borderRadius:"24px 24px 0 0",padding:"24px 20px 32px",width:"100%",maxHeight:"85%",overflowY:"auto",boxSizing:"border-box"}}>
            <div style={{fontWeight:900,fontSize:20,color:C.text,marginBottom:20}}>Gestionar Categorías</div>
            <div style={{marginBottom:16}}>
              <div style={{display:"flex",gap:8,marginBottom:10}}>
                {[["gasto","💸 Gasto"],["ingreso","💰 Ingreso"]].map(([k,l])=>(
                  <button key={k} onClick={()=>setNewCatType(k)} style={{flex:1,padding:"9px",borderRadius:12,border:"2px solid "+(newCatType===k?(k==="gasto"?"#E53935":C.green):C.border),background:newCatType===k?(k==="gasto"?"#FFEBEE":C.greenL):C.white,color:newCatType===k?(k==="gasto"?"#C62828":C.green):C.mutedDark,fontSize:13,cursor:"pointer",fontWeight:700}}>{l}</button>
                ))}
              </div>
              <div style={{display:"flex",gap:8}}>
                <input value={newCatName} onChange={e=>setNewCatName(e.target.value)} placeholder="Nueva categoría..." style={{flex:1,padding:"12px 14px",borderRadius:12,border:"1.5px solid "+C.border,fontSize:14,background:C.blueL,color:C.text,outline:"none"}}/>
                <button onClick={()=>{if(!newCatName.trim())return;setCustomCats(p=>[...p,{id:Date.now(),name:newCatName.trim(),type:newCatType}]);setNewCatName("");}} style={{padding:"12px 18px",borderRadius:12,border:"none",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",color:C.white,fontSize:16,cursor:"pointer",fontWeight:800}}>+</button>
              </div>
            </div>
            <div style={{fontSize:12,fontWeight:700,color:C.mutedDark,marginBottom:8}}>💸 GASTOS</div>
            {customCats.filter(c=>c.type==="gasto").map(c=>(
              <div key={c.id} style={{display:"flex",alignItems:"center",gap:10,padding:"10px 12px",borderRadius:12,background:"#FFF5F5",border:"1px solid #FFCDD2",marginBottom:6}}>
                <div style={{width:8,height:8,borderRadius:"50%",background:"#E53935",flexShrink:0}}></div>
                <span style={{flex:1,fontSize:14,fontWeight:600,color:C.text}}>{c.name}</span>
                <button onClick={()=>setCustomCats(p=>p.filter(x=>x.id!==c.id))} style={{background:"#FFEBEE",border:"none",borderRadius:"50%",width:28,height:28,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#C62828" strokeWidth="3" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
              </div>
            ))}
            <div style={{fontSize:12,fontWeight:700,color:C.mutedDark,margin:"14px 0 8px"}}>💰 INGRESOS</div>
            {customCats.filter(c=>c.type==="ingreso").map(c=>(
              <div key={c.id} style={{display:"flex",alignItems:"center",gap:10,padding:"10px 12px",borderRadius:12,background:C.greenL,border:"1px solid #C8E6C9",marginBottom:6}}>
                <div style={{width:8,height:8,borderRadius:"50%",background:C.green,flexShrink:0}}></div>
                <span style={{flex:1,fontSize:14,fontWeight:600,color:C.text}}>{c.name}</span>
                <button onClick={()=>setCustomCats(p=>p.filter(x=>x.id!==c.id))} style={{background:"#FFEBEE",border:"none",borderRadius:"50%",width:28,height:28,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#C62828" strokeWidth="3" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
              </div>
            ))}
            <button onClick={()=>setShowCatModal(false)} style={{width:"100%",padding:"13px",borderRadius:12,border:"none",background:C.bg,color:C.mutedDark,fontSize:14,cursor:"pointer",fontWeight:700,marginTop:16}}>Cerrar</button>
          </div>
        </div>
      )}
      {showMovModal&&(
        <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:"rgba(0,0,0,0.55)",zIndex:999,display:"flex",alignItems:"flex-end"}}>
          <div style={{background:C.white,borderRadius:"24px 24px 0 0",padding:"24px 20px 32px",width:"100%",boxSizing:"border-box"}}>
            <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:20}}>
              <div style={{width:40,height:40,borderRadius:12,background:showMovModal==="ingreso"?"linear-gradient(135deg,#52C048,#65CE5A)":"linear-gradient(135deg,#E53935,#EF5350)",display:"flex",alignItems:"center",justifyContent:"center",fontSize:20,color:C.white}}>{showMovModal==="ingreso"?"↑":"↓"}</div>
              <div style={{fontWeight:900,fontSize:20,color:C.text}}>{editMovId?(showMovModal==="ingreso"?"Editar Ingreso":"Editar Gasto"):(showMovModal==="ingreso"?"Nuevo Ingreso":"Nuevo Gasto")}</div>
            </div>
            <div style={{marginBottom:14}}>
              <label style={{fontSize:13,color:C.blue,fontWeight:700,display:"block",marginBottom:6}}>Categoría</label>
              <input value={movCat} onChange={e=>setMovCat(e.target.value)} placeholder={showMovModal==="ingreso"?"Ej: Cobros clases":"Ej: Canchas"} style={{width:"100%",padding:"13px 16px",borderRadius:12,border:"none",fontSize:14,boxSizing:"border-box",background:C.blueL,color:C.text,outline:"none"}}/>
              <div style={{display:"flex",flexWrap:"wrap",gap:6,marginTop:8}}>
                {customCats.filter(c=>c.type===showMovModal).map(c=>(
                  <button key={c.id} onClick={()=>setMovCat(c.name)} style={{padding:"4px 12px",borderRadius:20,border:"1.5px solid "+(movCat===c.name?C.blue2:C.border),background:movCat===c.name?C.blueL:C.white,color:movCat===c.name?C.blue2:C.mutedDark,fontSize:12,cursor:"pointer",fontWeight:600}}>{c.name}</button>
                ))}
              </div>
            </div>
            <div style={{marginBottom:14}}>
              <label style={{fontSize:13,color:C.blue,fontWeight:700,display:"block",marginBottom:6}}>Monto (₲)</label>
              <MoneyInput value={parseInt(movAmount)||0} onChange={v=>setMovAmount(v)} placeholder="200000" style={{width:"100%",padding:"13px 16px",borderRadius:12,border:"none",fontSize:15,fontWeight:700,boxSizing:"border-box",background:C.blueL,color:C.text,outline:"none"}}/>
            </div>
            <div style={{marginBottom:24}}>
              <label style={{fontSize:13,color:C.blue,fontWeight:700,display:"block",marginBottom:6}}>Fecha</label>
              <input type="date" value={movDate} onChange={e=>setMovDate(e.target.value)} style={{width:"100%",padding:"13px 16px",borderRadius:12,border:"none",fontSize:14,boxSizing:"border-box",background:C.blueL,color:C.text,outline:"none",cursor:"pointer"}}/>
            </div>
            <div style={{display:"flex",gap:10}}>
              <button onClick={()=>{setShowMovModal(null);setEditMovId(null);setMovCat("");setMovAmount("");setMovDate("");}} style={{flex:1,padding:"14px",borderRadius:14,border:"1.5px solid "+C.border,background:C.white,cursor:"pointer",fontSize:14,color:C.mutedDark,fontWeight:700}}>Cancelar</button>
              <button onClick={()=>{
                // ₲0 is a valid amount only for a linked mensual income (its paid month can be ₲0); a manual
                // income/expense still requires a non-zero amount, as before.
                const linkedEdit=!!editMovId&&!!(expenses.find(e=>e.id===editMovId)||{}).pagoLinkId;
                if(!movCat.trim()||(linkedEdit?(movAmount===""||movAmount===null||movAmount===undefined):!movAmount)){alert("Completá categoría y monto.");return;}
                const date=movDate||(selMonth+"-01");
                if(editMovId){
                  const original=expenses.find(e=>e.id===editMovId);
                  if(original&&original.pagoLinkId){
                    // Linked mensual income: amount/date are corrected on the income AND its paid
                    // mensualidad together (App.handleEditLinkedMensualIncome), or not at all.
                    const res=onEditLinkedMensualIncome?onEditLinkedMensualIncome({expenseId:editMovId,amount:parseInt(movAmount),date,category:movCat}):{status:"blocked"};
                    if(res.status!=="ok"){alert("No se pudo actualizar este pago mensual de forma segura. Revisalo en Detalles de Pagos.");return;}
                  } else {
                    setExpenses(prev=>prev.map(e=>e.id===editMovId?{...e,category:movCat,amount:parseInt(movAmount),date,type:showMovModal}:e));
                  }
                  setEditMovId(null);
                } else {
                  setExpenses(prev=>[...prev,{id:Date.now(),category:movCat,amount:parseInt(movAmount),type:showMovModal,date}]);
                }
                setShowMovModal(null);setMovCat("");setMovAmount("");setMovDate("");
              }} style={{flex:1,padding:"14px",borderRadius:14,border:"none",background:showMovModal==="ingreso"?"linear-gradient(135deg,#52C048,#65CE5A)":"linear-gradient(135deg,#E53935,#EF5350)",color:"#fff",cursor:"pointer",fontSize:14,fontWeight:800}}>{editMovId?"Actualizar":"Guardar"}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// Student Portal — payment-method label: stored values keep their original casing ("Efectivo"/"efectivo");
// only what the student reads is normalized.
const portalMethodLabel=(m)=>{const k=String(m||"").trim().toLowerCase();return ({efectivo:"Efectivo",transferencia:"Transferencia",tarjeta:"Tarjeta"})[k]||(k?k.charAt(0).toUpperCase()+k.slice(1):"");};
const portalDate=(ds)=>{const [y,m,d]=String(ds||"").split("-");return y&&m&&d?d+"/"+m+"/"+y:"";};
// Student Portal payment list: the same history the coach's Historial de Pagos is built from
// (buildStudentPaymentHistory), keeping every combo/individual/legacy payment exactly as before and, for mensual
// months, ONLY the effective payment events — voided or half-voided events stay coach-only information.
const buildPortalPaymentList=(s,expenses)=>buildStudentPaymentHistory(s,expenses).filter(p=>p.eventEstado===undefined||p.eventEstado==="pagado");
// Student Portal — ESTADO MENSUAL of ONE mensual obligation (the one Cobros shows: getVisibleMensualEntitlement),
// read through the same helpers as the Cobros card: buildMensualSummary (modern) / buildMensualLegacySummary
// (legacy). Never a class-package reading. compact = the Mi Familia variant.
function MensualPortalBlock({ combo, compact=false }) {
  if(!combo) return null;
  const header=<div style={{fontSize:11,fontWeight:700,color:C.mutedDark,letterSpacing:1,marginBottom:8,textAlign:"center"}}>ESTADO MENSUAL</div>;
  const pill=(tone,text)=><span style={{display:"inline-block",fontSize:compact?10:12,fontWeight:800,color:tone.color,background:tone.bg,border:"1.5px solid "+tone.border,borderRadius:20,padding:compact?"2px 8px":"4px 12px",whiteSpace:"nowrap"}}>{text}</span>;
  const OK={bg:"#E8F5E9",border:"#66BB6A",color:"#2E7D32"}, WAIT={bg:"#FFF8E1",border:"#FFB74D",color:"#F57F17"}, BAD={bg:"#FFEBEE",border:"#EF5350",color:"#C62828"};
  if(!isModernMensual(combo)){
    const {diffDays,overdue}=buildMensualLegacySummary(combo);
    const status=overdue?pill(BAD,diffDays+" días vencido"):pill(OK,"Pago al día ✓");
    if(compact) return <div data-portal-mensual="legacy" style={{marginTop:8,textAlign:"left"}}>{status}</div>;
    return (
      <div data-portal-mensual="legacy" style={{margin:"8px 12px 0"}}>
        {header}
        <div style={{background:C.white,borderRadius:20,padding:"14px 16px",boxShadow:"0 2px 12px rgba(44,94,247,0.08)",textAlign:"center"}}>{status}</div>
      </div>
    );
  }
  const sm=buildMensualSummary(combo);
  const status=sm.isAlDia?pill(OK,"✓ Al día"):sm.isMora?pill(BAD,"En mora · "+sm.diasV+" días"):pill(WAIT,"⏳ Pendiente");
  const row=sm.currentRow;
  const rowStatus=row?(row.estado==="pagado"?pill(OK,"✓ Pagado"):row.estado==="mora"?pill(BAD,"En mora"):pill(WAIT,"Pendiente")):null;
  const nextStatus=sm.showNext?(sm.nextPaid?pill(OK,"✓ Pagado"):pill(WAIT,"Pendiente")):null;
  const line=(label,value,badge,sub)=>(
    <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,padding:compact?"4px 0":"9px 0",borderTop:compact?"none":"1px solid "+C.border}}>
      <div style={{textAlign:"left",minWidth:0}}>
        <div style={{fontSize:compact?10:11,fontWeight:700,color:C.mutedDark}}>{label}</div>
        <div style={{fontSize:compact?12:14,fontWeight:800,color:C.text}}>{value}</div>
        {sub&&<div style={{fontSize:11,color:C.mutedDark,marginTop:1}}>{sub}</div>}
      </div>
      {badge}
    </div>
  );
  if(compact) return (
    <div data-portal-mensual="modern" style={{marginTop:8}}>
      <div style={{textAlign:"left",marginBottom:2}}>{status}</div>
      {sm.showNext&&line("Próxima mensualidad",mensualPeriodLabel(sm.nextMes)+" · "+fmtMoney(sm.nextMonto),nextStatus)}
    </div>
  );
  return (
    <div data-portal-mensual="modern" style={{margin:"8px 12px 0"}}>
      {header}
      <div style={{background:C.white,borderRadius:20,padding:"12px 16px",boxShadow:"0 2px 12px rgba(44,94,247,0.08)"}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,paddingBottom:10}}>
          {status}
          <div style={{fontSize:11,color:C.mutedDark,textAlign:"right"}}>Cobro: día {sm.cobroDia} de cada mes · Gracia: {sm.graciaDias} días</div>
        </div>
        {sm.isMora&&<div style={{fontSize:12,color:"#C62828",fontWeight:700,paddingBottom:8,textAlign:"left"}}>Debe: {sm.moraMonths.join(", ")}</div>}
        {row&&line("Mes actual",mensualPeriodLabel(sm.curMes)+" · "+fmtMoney(row.monto),rowStatus,
          row.estado==="pagado"&&row.fechaPago?"Pagado el "+portalDate(row.fechaPago)+(row.method?" · "+portalMethodLabel(row.method):""):null)}
        {sm.showNext&&line("Próxima mensualidad",mensualPeriodLabel(sm.nextMes)+" · "+fmtMoney(sm.nextMonto),nextStatus)}
      </div>
    </div>
  );
}

function StudentApp({ student: initialStudent, onExit, classes=[], notifications=[], sendNotification, coachId, students=[], families=[], expenses=[] }) {
  const [tab,setTab]=useState("home");
  const [student,setStudent]=useState(initialStudent);
  const [saveError,setSaveError]=useState(null); // null | "error"
  // Family account view: only visible if this student is the family's payment representative.
  // student.familyId remains the sole membership source; nothing here writes payment data.
  const myFamily=(families||[]).find(f=>f.responsible?.studentId===student.id);
  const familyMembers=myFamily?(students||[]).filter(s=>s.familyId===myFamily.id&&s.id!==student.id):[];
  const [msg,setMsg]=useState("");
  const [msgs,setMsgs]=useState([]);
  const [alerts,setAlerts]=useState([]);
  const [unreadChatCount,setUnreadChatCount]=useState(0);
  const [oldPass,setOldPass]=useState(""); const [newPass,setNewPass]=useState(""); const [newPass2,setNewPass2]=useState("");
  const [passBusy,setPassBusy]=useState(false);
  const [passResult,setPassResult]=useState(null); // {ok,message} from changePassword
  const combo=getCombo(student); const rem=getRem(student);
  const handleChangePassword=async()=>{
    setPassBusy(true);setPassResult(null);
    const result=await changePassword({client:supabase,currentPassword:oldPass,newPassword:newPass,confirmPassword:newPass2});
    setPassBusy(false);setPassResult(result);
    if(result.ok){setOldPass("");setNewPass("");setNewPass2("");}
  };

  // Send message from student to coach
  const send=async()=>{
    if(!msg.trim()||!coachId||!student?.id) return;
    const text=msg.trim();setMsg("");
    await supabase.from("messages").insert({coach_id:coachId,student_id:student.id,text,from_coach:false,is_alert:false});
  };

  // Load messages from Supabase
  useEffect(()=>{
    if(!coachId||!student?.id) return;
    const dismissedKey="izi_dismissed_alerts_"+student.id;
    const dismissed=JSON.parse(localStorage.getItem(dismissedKey)||"[]");
    supabase.from("messages").select("*").eq("coach_id",coachId).eq("student_id",student.id).order("created_at",{ascending:true})
      .then(({data})=>{
        setMsgs(data||[]);
        setAlerts((data||[]).filter(m=>m.is_alert&&m.from_coach&&!dismissed.includes(m.id)).slice(-3).reverse());
        setUnreadChatCount((data||[]).filter(m=>m.from_coach&&!m.read).length);
      });
    const channel=supabase.channel("student_chat_"+coachId+"_"+student.id)
      .on("postgres_changes",{event:"INSERT",schema:"public",table:"messages",filter:`coach_id=eq.${coachId}`},(payload)=>{
        if(payload.new.student_id===student.id){
          setMsgs(p=>[...p,payload.new]);
          if(payload.new.is_alert&&payload.new.from_coach) setAlerts(p=>[payload.new,...p].slice(0,3));
          if(payload.new.from_coach&&!payload.new.read) setUnreadChatCount(p=>p+1);
        }
      }).subscribe();
    return ()=>supabase.removeChannel(channel);
  },[coachId,student?.id]);

  // Mark coach messages as read when the student opens the Chat tab
  useEffect(()=>{
    if(tab!=="chat"||!coachId||!student?.id) return;
    setUnreadChatCount(0);
    supabase.rpc("mark_student_messages_read")
      .then(({error})=>{if(error)console.error("mark read error:",error);});
  },[tab,coachId,student?.id]);
  // E2b: routed through the update_my_student_profile RPC (SECURITY DEFINER,
  // resolves coach_id/student_id server-side from auth.uid() via
  // student_auth, locks and patches the matching student atomically) —
  // replaces the earlier client-side optimistic-concurrency version, whose
  // CAS reads/writes were themselves blocked by RLS for a student session
  // (coach_data has no UPDATE policy for students; the RPC is the only
  // sanctioned write path). No coachId/studentId sent — the RPC doesn't
  // accept them. Only navigates away once the RPC confirms success; any
  // failure keeps the edit screen up with the typed fields untouched.
  const saveProfile=async()=>{
    setSaveError(null);
    const {error}=await supabase.rpc("update_my_student_profile",{
      p_name:student.name,
      p_phone:student.phone||"",
      p_email:student.email||"",
    });
    if(error){
      console.error("saveProfile error:",error);
      setSaveError("error");
      return;
    }
    setTab("home");
  };
  const attLogs=[];
  classes.forEach(cls=>{
    if(!cls.students||!cls.students.includes(student.id)) return;
    (cls.attendanceLog||[]).forEach(entry=>{
      if(!entry.present||!entry.present.includes(student.id)) return;
      const d=new Date(entry.date+"T12:00:00");
      attLogs.push({date:entry.date,day:entry.day,month:MONTHS[d.getMonth()],dayNum:d.getDate(),className:cls.title,time:cls.time});
    });
  });
  attLogs.sort((a,b)=>b.date.localeCompare(a.date));

  // Student's classes schedule
  const myClasses=classes.filter(c=>c.students&&c.students.includes(student.id));

  // Canonical "Estado de Cuenta" counters — same source as Cobros/Alumnos
  // (getAccountCounters). Thin wrapper only so the own account and family members
  // share one call shape; it does not recompute or override any rule.
  const computeAccountStats=(memberStudent,memberClasses)=>getAccountCounters(memberStudent,memberClasses);
  // Per OBLIGATION, never per student (a student can hold mensual + combo/individual at once): the class-package
  // boxes show whenever the person has a visible combo/individual (same getVisibleClassEntitlements as Cobros), and
  // stay exactly as before for anyone without a visible mensual; they are hidden only for a mensual-only person,
  // whose ESTADO MENSUAL (getVisibleMensualEntitlement, the one Cobros shows) is shown instead/as well.
  const showClassBoxesFor=(person,personClasses)=>getVisibleClassEntitlements(person,personClasses).length>0||!getVisibleMensualEntitlement(person);

  // Shared "Mis Clases" card rendering — same logic used for the own classes and for family members' classes
  const renderClassCards=(person,personClasses)=>{
    return [...new Map(scheduleCards(personClasses).map(c=>[c.title,c])).values()].map(cls=>{
      // Rows of this card's class only (cards are grouped by title; a legacy combo without sourceClassId shows everywhere, as before).
      const cardSeriesIds=new Set(personClasses.filter(c=>c.title===cls.title).map(c=>String(c._seriesId!==undefined?c._seriesId:c.id)));
      const deduped=buildPersonSlotRows(person,personClasses,TODAY_DATE).filter(r=>r.sourceClassId===undefined||cardSeriesIds.has(String(r.sourceClassId)));
      return (
        <WhiteCard key={cls.id} style={{marginBottom:12}}>
          {/* The class title is the coach's internal label — the student reads days, time and place only. */}
          <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:10}}>
            {(cls.days||[]).map(d=><span key={d} style={{fontSize:11,padding:"3px 10px",borderRadius:20,background:C.blueL,color:C.blue2,fontWeight:600}}>{d}</span>)}
            <span style={{fontSize:12,color:C.mutedDark}}>🕐 {cls.time}{cls.timeEnd?" – "+cls.timeEnd:""}</span>
            {cls.court&&<span style={{fontSize:12,color:C.mutedDark}}>📍 {cls.court}</span>}
          </div>
          {deduped.length===0?<div style={{fontSize:12,color:C.mutedDark}}>Sin clases asignadas</div>:(
            <div>
              {deduped.map((item,i)=>{
                let leftBg,leftColor,leftLabel;
                if((item.historyRows||[]).length>1){leftBg=SLOT_BADGES.reprogrammed.bg;leftColor=SLOT_BADGES.reprogrammed.color;leftLabel="Reprogramada";}
                else if(item.isPaused){leftBg="#FFF3E0";leftColor="#E65100";leftLabel="Pausada";}
                else if(item.isCancelledClass){leftBg="#FFF0F0";leftColor="#C62828";leftLabel="Cancelada";}
                else if(item.isReprogWithDate){leftBg=SLOT_BADGES.reprogrammed.bg;leftColor=SLOT_BADGES.reprogrammed.color;leftLabel="Reprogramada";}
                else if(item.isReprogNoDate){leftBg="#E3F2FD";leftColor="#1565C0";leftLabel="A Reprogramar";}
                else if(item.isGiven){leftBg="#E8F5E9";leftColor="#2E7D32";leftLabel="Realizada";}
                else{leftBg=C.blueL;leftColor=C.blue2;leftLabel="Programada";}
                const rightBadge=slotPaymentBadge({isPaid:item.displayPaid,isPaused:item.isPaused},true);
                const rightBg=rightBadge.bg,rightColor=rightBadge.color,rightLabel=rightBadge.label;
                const cBg=item.isPaused?"#FFF3E0":item.isCancelledClass?"#FFF0F0":item.isReprogWithDate?"#E8F5E9":item.isReprogNoDate?"#E3F2FD":C.blueL;
                const cCol=item.isPaused?"#E65100":item.isCancelledClass?"#C62828":item.isReprogWithDate?"#2E7D32":item.isReprogNoDate?"#1565C0":C.blue2;
                return (
                  <SlotGroup key={i} number={i+1} item={item} fmt={fmtDate} compact borderColor={C.border} dateColor={C.text}
                    dateText={fmtDate(item.date)} dateTag={null}
                    circle={{size:26,numSize:10,bg:cBg,border:cCol,color:cCol}}
                    left={{bg:leftBg,color:leftColor,label:leftLabel}} right={{bg:rightBg,color:rightColor,label:rightLabel}}/>
                );
              })}
            </div>
          )}
        </WhiteCard>
      );
    });
  };

  const tabs=[
    {id:"home",label:"Inicio",icon:(col)=><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke={col} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 9.5L12 3l9 6.5V20a1 1 0 01-1 1H4a1 1 0 01-1-1V9.5z"/><path d="M9 21V12h6v9"/></svg>},
    {id:"clases",label:"Clases",icon:(col)=><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke={col} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="17" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>},
    {id:"chat",label:"Chat",icon:(col)=><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke={col} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg>},
    {id:"pagos",label:"Pagos",icon:(col)=><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke={col} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="6" width="20" height="14" rx="2"/><path d="M2 10h20"/><circle cx="12" cy="15" r="2"/></svg>},
    {id:"config",label:"Config",icon:(col)=><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke={col} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>},
  ];

  const unreadAlerts=alerts.length;

  return (
    <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,display:"flex",flexDirection:"column",background:C.bg,zIndex:10}}>
      {/* Header */}
      <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"calc(16px + var(--safe-top)) 16px 20px",flexShrink:0,boxShadow:"0 4px 20px rgba(26,61,181,0.3)"}}>
        <div style={{display:"flex",alignItems:"center",gap:12}}>
          <div style={{position:"relative"}}>
            {student.photo
              ?<img src={student.photo} style={{width:68,height:68,borderRadius:"50%",objectFit:"cover",border:"3px solid rgba(255,255,255,0.4)"}}/>
              :<div style={{width:68,height:68,borderRadius:"50%",background:"rgba(255,255,255,0.2)",border:"3px solid rgba(255,255,255,0.3)",display:"flex",alignItems:"center",justifyContent:"center",fontSize:24,fontWeight:800,color:C.white}}>{student.avatar}</div>
            }
            <div style={{position:"absolute",bottom:2,right:2,width:14,height:14,borderRadius:"50%",background:"#65CE5A",border:"2px solid #fff"}}></div>
          </div>
          <div style={{flex:1}}>
            <div style={{fontSize:11,color:"rgba(255,255,255,0.65)",fontWeight:600,letterSpacing:1,marginBottom:2}}>PORTAL ALUMNO</div>
            <div style={{fontSize:22,fontWeight:900,color:C.white,letterSpacing:-0.3}}>{student.name}</div>
          </div>
          <button onClick={()=>setTab("home")} style={{position:"relative",background:"rgba(255,255,255,0.18)",border:"1.5px solid rgba(255,255,255,0.30)",borderRadius:14,width:48,height:48,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 01-3.46 0"/></svg>
            {unreadAlerts>0&&<span style={{position:"absolute",top:-6,right:-6,background:"#FF4757",color:"#fff",borderRadius:"50%",width:20,height:20,fontSize:11,fontWeight:800,display:"flex",alignItems:"center",justifyContent:"center",border:"2px solid #fff"}}>{unreadAlerts}</span>}
          </button>
        </div>
      </div>

      {/* Content */}
      <div style={{flex:1,display:"flex",flexDirection:"column",overflow:"hidden",minHeight:0}}>

        {/* HOME */}
        {tab==="home"&&(
          <div style={{flex:1,overflowY:"auto",paddingBottom:"calc(120px + env(safe-area-inset-bottom, 34px))",background:C.bg}}>

            {/* Hero card - Bienvenida + Próxima clase */}
            <div style={{background:C.white,margin:"12px 12px 0",borderRadius:20,padding:16,boxShadow:"0 2px 12px rgba(44,94,247,0.08)",display:"flex",gap:14,alignItems:"stretch"}}>
              <div style={{flexShrink:0}}>
                {student.photo
                  ?<img src={student.photo} style={{width:90,height:110,borderRadius:14,objectFit:"cover"}}/>
                  :<div style={{width:90,height:110,borderRadius:14,background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:32,fontWeight:900,color:C.white}}>{student.avatar}</div>
                }
              </div>
              <div style={{flex:1,paddingTop:4,display:"flex",flexDirection:"column",justifyContent:"space-between"}}>
                <div>
                  <div style={{fontSize:13,color:C.mutedDark,fontWeight:600,letterSpacing:0.3,textAlign:"left"}}>BUEN DIA,</div>
                  <div style={{fontSize:28,fontWeight:900,color:C.blue2,letterSpacing:-0.5,lineHeight:1,textTransform:"uppercase",textAlign:"left"}}>{student.name?student.name.split(" ")[0]:"ALUMNO"}</div>
                </div>
                {scheduleCards(myClasses).length>0?(()=>{
                  const next=[...scheduleCards(myClasses)].filter(c=>c.date>=TODAY_DATE).sort((a,b)=>a.date.localeCompare(b.date))[0]||scheduleCards(myClasses)[0];
                  const d=new Date((next?.date||TODAY_DATE)+"T12:00:00");
                  const wD=["Domingo","Lunes","Martes","Miércoles","Jueves","Viernes","Sábado"];
                  const mN=["Enero","Febrero","Marzo","Abril","Mayo","Junio","Julio","Agosto","Septiembre","Octubre","Noviembre","Diciembre"];
                  return (
                    <div style={{textAlign:"left"}}>
                      <div style={{fontSize:10,color:C.mutedDark,fontWeight:700,letterSpacing:0.5,marginBottom:2}}>TU PRÓXIMA CLASE ES</div>
                      <div style={{fontSize:13,fontWeight:800,color:C.blue2,lineHeight:1.4,textTransform:"uppercase",textAlign:"left"}}>{wD[d.getDay()]+" "+d.getDate()+" DE "+mN[d.getMonth()]+","}<br/>{next?.time}</div>
                    </div>
                  );
                })():(
                  <div style={{fontSize:12,color:C.mutedDark,textAlign:"left"}}>Sin clases programadas</div>
                )}
              </div>
            </div>

            {/* Tus Clases */}
            {scheduleCards(myClasses).length>0&&(()=>{
              const cls=[...new Map(scheduleCards(myClasses).map(c=>[c.title,c])).values()][0];
              return (
                <div style={{background:C.white,margin:"8px 12px 0",borderRadius:20,padding:"14px 16px",boxShadow:"0 2px 12px rgba(44,94,247,0.08)"}}>
                  <div style={{fontSize:11,fontWeight:700,color:C.mutedDark,letterSpacing:1,marginBottom:10,textAlign:"center"}}>TUS CLASES</div>
                  <div style={{display:"flex",alignItems:"center",gap:6,flexWrap:"wrap"}}>
                    {(cls.days||[]).map(d=><span key={d} style={{fontSize:12,padding:"5px 10px",borderRadius:20,background:C.blue2,color:"#fff",fontWeight:700}}>{d.slice(0,2)}</span>)}
                    <span style={{fontSize:13,fontWeight:700,color:C.mutedDark,marginLeft:4}}>{cls.time}{cls.timeEnd?" - "+cls.timeEnd:""}</span>
                    {cls.court&&<span style={{fontSize:12,color:C.mutedDark}}>· {cls.court}</span>}
                  </div>
                </div>
              );
            })()}

            {/* Estado de Cuenta — class obligations (combo/individual) */}
            {showClassBoxesFor(student,myClasses)&&(()=>{
              const stats=computeAccountStats(student,myClasses);
              const boxes=[
                {label:"Pendiente",val:stats.noPagadas,bg:"#FFEBEE",color:"#C62828"},
                {label:"Pagada",val:stats.pagadas,bg:C.greenL,color:"#2E7D32"},
                {label:"Restantes",val:stats.restantes,bg:C.blueL,color:C.blue2},
                {label:"Realizada",val:stats.realizadas,bg:"#F5F5F5",color:"#616161"},
              ];
              return (
                <div style={{margin:"8px 12px 0"}}>
                  <div style={{fontSize:11,fontWeight:700,color:C.mutedDark,letterSpacing:1,marginBottom:8,textAlign:"center"}}>ESTADO DE CUENTA</div>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr 1fr",gap:8}}>
                    {boxes.map(b=>(
                      <div key={b.label} style={{background:b.bg,borderRadius:14,padding:"14px 6px",textAlign:"center"}}>
                        <div style={{fontSize:28,fontWeight:900,color:b.color,lineHeight:1}}>{b.val}</div>
                        <div style={{fontSize:10,fontWeight:700,color:b.color,marginTop:4}}>{b.label}</div>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })()}
            {/* Estado Mensual — mensual obligation, same reading as Cobros */}
            <MensualPortalBlock combo={getVisibleMensualEntitlement(student)}/>

            {/* Mi Familia — visible solo si sos el responsable de pago de la familia. Solo lectura: cada alumno mantiene su cuenta separada. */}
            {familyMembers.length>0&&(
              <div style={{margin:"8px 12px 0"}}>
                <div style={{fontSize:11,fontWeight:700,color:C.mutedDark,letterSpacing:1,marginBottom:8,textAlign:"center"}}>MI FAMILIA</div>
                <div style={{background:C.white,borderRadius:20,padding:"4px 16px",boxShadow:"0 2px 12px rgba(44,94,247,0.08)"}}>
                  {familyMembers.map((m,i)=>{
                    const mClassesList=classes.filter(c=>c.students&&c.students.includes(m.id));
                    const mSched=scheduleCards(mClassesList);
                    const mDays=mSched.length>0?mSched[0].days:[];
                    const mTime=mSched.length>0?mSched[0].time:"";
                    const mCourt=mSched.length>0?mSched[0].court:"";
                    const mStats=computeAccountStats(m,mClassesList);
                    const mBoxes=[
                      {label:"Pendiente",val:mStats.noPagadas,bg:"#FFEBEE",color:"#C62828"},
                      {label:"Pagada",val:mStats.pagadas,bg:C.greenL,color:"#2E7D32"},
                      {label:"Restantes",val:mStats.restantes,bg:C.blueL,color:C.blue2},
                      {label:"Realizada",val:mStats.realizadas,bg:"#F5F5F5",color:"#616161"},
                    ];
                    return (
                      <div key={m.id} style={{padding:"12px 0",borderBottom:i<familyMembers.length-1?"1px solid "+C.border:"none"}}>
                        <div style={{display:"flex",alignItems:"center",gap:10}}>
                          {m.photo?<img src={m.photo} style={{width:40,height:40,borderRadius:"50%",objectFit:"cover",flexShrink:0}}/>:<div style={{width:40,height:40,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:13,fontWeight:700,color:C.white,flexShrink:0}}>{m.avatar}</div>}
                          <div style={{flex:1,textAlign:"left"}}>
                            <div style={{fontSize:13,fontWeight:700,color:C.text}}>{m.name}{m.id===student.id?" (vos)":""}</div>
                            {(mDays.length>0||mTime)&&(
                              <div style={{display:"flex",alignItems:"center",gap:6,marginTop:3,flexWrap:"wrap"}}>
                                {mDays.map(d=><span key={d} style={{fontSize:10,padding:"2px 6px",borderRadius:20,background:C.blueL,color:C.blue2,fontWeight:600}}>{d}</span>)}
                                {mTime&&<span style={{fontSize:11,color:C.mutedDark}}>{mTime}{mCourt?" · "+mCourt:""}</span>}
                              </div>
                            )}
                          </div>
                        </div>
                        {showClassBoxesFor(m,mClassesList)&&<div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr 1fr",gap:6,marginTop:8}}>
                          {mBoxes.map(b=>(
                            <div key={b.label} style={{background:b.bg,borderRadius:10,padding:"8px 4px",textAlign:"center"}}>
                              <div style={{fontSize:16,fontWeight:900,color:b.color,lineHeight:1}}>{b.val}</div>
                              <div style={{fontSize:8,fontWeight:700,color:b.color,marginTop:2}}>{b.label}</div>
                            </div>
                          ))}
                        </div>}
                        <MensualPortalBlock combo={getVisibleMensualEntitlement(m)} compact/>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div style={{padding:"10px 12px 0"}}>
              {/* Chat button */}
              <button onClick={()=>setTab("chat")} style={{width:"100%",padding:"18px",borderRadius:16,border:"none",background:"linear-gradient(135deg,#2E7D32,#43A047,#65CE5A)",color:C.white,fontSize:15,cursor:"pointer",fontWeight:800,letterSpacing:0.3,marginBottom:12,boxShadow:"0 6px 20px rgba(101,206,90,0.35)",display:"flex",alignItems:"center",justifyContent:"center",gap:10}}>
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg>
                Chatear con el Entrenador
              </button>
              {/* Alerts */}
              {alerts.length>0&&(
                <div>
                  <div style={{fontSize:11,fontWeight:700,color:C.mutedDark,letterSpacing:1,marginBottom:8,textAlign:"center"}}>AVISO DEL ENTRENADOR</div>
                  {alerts.map((a,i)=>(
                    <div key={a.id||i} style={{background:"#fdf3e2",borderRadius:16,padding:"14px 16px",marginBottom:10,display:"flex",gap:12,alignItems:"center",border:"1px solid #F5C842"}}>
                      <div style={{width:40,height:40,borderRadius:12,background:"#fff",border:"1px solid #F5C842",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#E65100" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 01-3.46 0"/></svg>
                      </div>
                      <div style={{flex:1}}>
                        <div style={{fontSize:13,color:"#5D3A00",fontWeight:700,lineHeight:1.4}}>{a.text}</div>
                        <div style={{fontSize:11,color:"#E65100",marginTop:3,fontWeight:500}}>{a.created_at?new Date(a.created_at).toLocaleDateString("es",{day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"}):""}</div>
                      </div>
                      <button onClick={()=>{setAlerts(p=>p.filter(x=>x!==a));if(a.id){const dk="izi_dismissed_alerts_"+student.id;const d=JSON.parse(localStorage.getItem(dk)||"[]");d.push(a.id);localStorage.setItem(dk,JSON.stringify(d));}}} style={{background:"none",border:"none",cursor:"pointer",padding:4,flexShrink:0,opacity:0.5}}>
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#5D3A00" strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* CLASES */}
        {tab==="clases"&&(
          <div style={{flex:1,overflowY:"auto",padding:16,paddingBottom:"calc(120px + env(safe-area-inset-bottom, 34px))"}}>
            <div style={{fontSize:16,fontWeight:800,color:C.text,marginBottom:16}}>Tus Clases</div>
            {myClasses.length===0&&<div style={{textAlign:"center",padding:"32px 0",color:C.mutedDark}}>No tenés clases asignadas aún</div>}
            {renderClassCards(student,myClasses)}
            {/* Clases de la familia — solo los hijos relacionados (student.familyId), cada uno con sus propias clases */}
            {familyMembers.length>0&&familyMembers.map(m=>{
              const mClasses=classes.filter(c=>c.students&&c.students.includes(m.id));
              return (
                <div key={m.id} style={{marginTop:20}}>
                  <div style={{fontSize:11,fontWeight:700,color:C.mutedDark,letterSpacing:1,marginBottom:10}}>CLASES DE {m.name.toUpperCase()}</div>
                  {mClasses.length===0?<div style={{fontSize:12,color:C.mutedDark,marginBottom:12}}>Sin clases asignadas</div>:renderClassCards(m,mClasses)}
                </div>
              );
            })}
          </div>
        )}

        {/* CHAT */}
        {tab==="chat"&&(
          <div style={{flex:1,display:"flex",flexDirection:"column",overflow:"hidden",height:"100%"}}>
            <div style={{padding:"10px 16px",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",display:"flex",alignItems:"center",gap:10,flexShrink:0,zIndex:2}}>
              <div style={{width:38,height:38,borderRadius:"50%",background:C.whiteA,display:"flex",alignItems:"center",justifyContent:"center",fontSize:13,fontWeight:700,color:C.white}}>E</div>
              <div><div style={{fontWeight:700,fontSize:14,color:C.white}}>Tu Entrenador</div><div style={{fontSize:11,color:C.muted}}>● En línea</div></div>
            </div>
            <div style={{flex:1,overflowY:"auto",padding:"12px 16px",display:"flex",flexDirection:"column",gap:8,background:C.bg,minHeight:0,paddingBottom:"calc(80px + env(safe-area-inset-bottom,0px))"}}>
              {msgs.map((m,i)=>(
                <div key={m.id||i} style={{display:"flex",justifyContent:m.from_coach?"flex-start":"flex-end",gap:8,alignItems:"flex-end"}}>
                  {m.from_coach&&<div style={{width:28,height:28,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:10,fontWeight:700,color:C.white,flexShrink:0}}>E</div>}
                  <div style={{maxWidth:"72%"}}>
                    {m.is_alert&&m.from_coach&&<div style={{fontSize:10,color:"#E65100",fontWeight:700,marginBottom:2}}>📢 ALERTA</div>}
                    <div style={{padding:"10px 14px",fontSize:13,borderRadius:m.from_coach?"18px 18px 18px 4px":"18px 18px 4px 18px",background:m.from_coach?m.is_alert?"#fdf3e2":C.white:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",color:m.from_coach?m.is_alert?"#5D3A00":C.text:C.white,border:m.is_alert?"1px solid #F5C842":"none"}}>
                      {m.text}
                    </div>
                    <div style={{fontSize:10,color:C.mutedDark,marginTop:2,textAlign:m.from_coach?"left":"right"}}>{m.created_at?new Date(m.created_at).toLocaleTimeString("es",{hour:"2-digit",minute:"2-digit"}):""}</div>
                  </div>
                </div>
              ))}
            </div>
            <div style={{padding:"10px 16px",background:C.white,borderTop:"1px solid "+C.border,display:"flex",gap:8,alignItems:"center",flexShrink:0,zIndex:2,marginBottom:"calc(64px + env(safe-area-inset-bottom,0px))"}}>
              <input value={msg} onChange={e=>setMsg(e.target.value)} onKeyDown={e=>e.key==="Enter"&&send()} placeholder="Escribí un mensaje..." style={{flex:1,padding:"10px 16px",borderRadius:24,border:"1.5px solid "+C.border,fontSize:14,background:C.bg,color:C.text,outline:"none"}}/>
              <button onClick={send} style={{background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",border:"none",borderRadius:"50%",width:44,height:44,cursor:"pointer",color:C.white,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
              </button>
            </div>
          </div>
        )}

        {/* PAGOS */}
        {tab==="pagos"&&(
          <div style={{flex:1,overflowY:"auto",padding:16,paddingBottom:"calc(120px + env(safe-area-inset-bottom, 34px))"}}>
            <div style={{fontSize:16,fontWeight:800,color:C.text,marginBottom:16}}>Historial de Pagos</div>
            {buildPortalPaymentList(student,expenses).length===0&&(
              <div style={{textAlign:"center",padding:"32px 0",color:C.mutedDark}}>Sin pagos registrados aún</div>
            )}
            {buildPortalPaymentList(student,expenses).sort((a,b)=>String(b.date||"").localeCompare(String(a.date||""))).map((p,i)=>(
              <WhiteCard key={i} style={{marginBottom:10}}>
                <div style={{display:"flex",alignItems:"center",gap:12}}>
                  <div style={{width:44,height:44,borderRadius:12,background:"linear-gradient(135deg,#52C048,#65CE5A)",display:"flex",alignItems:"center",justifyContent:"center",fontSize:20,flexShrink:0}}>✓</div>
                  <div style={{flex:1}}>
                    <div style={{fontWeight:700,fontSize:14,color:C.text}}>
                      {p.eventEstado!==undefined?"📅 Mensualidad "+mensualPeriodLabel(p.mes):p.comboTotal===null?"📅 Plan Mensual":"📦 "+p.qty+" clase"+(p.qty>1?"s":"")}
                    </div>
                    <div style={{fontSize:12,color:C.mutedDark,marginTop:2}}>{p.eventEstado!==undefined?(p.date?"Pagado el "+portalDate(p.date):"")+(p.method?(p.date?" · ":"")+portalMethodLabel(p.method):""):p.date}</div>
                    {p.payMonth&&<div style={{fontSize:11,color:C.blue2,fontWeight:600,marginTop:2}}>Mes: {(["Enero","Febrero","Marzo","Abril","Mayo","Junio","Julio","Agosto","Septiembre","Octubre","Noviembre","Diciembre"][parseInt(p.payMonth?.split("-")[1])-1]||"")} {p.payMonth?.split("-")[0]}</div>}
                  </div>
                  <div style={{textAlign:"right"}}>
                    <div style={{fontWeight:800,color:C.blue2,fontSize:16}}>{fmtMoneyShort(p.amount)}</div>
                    <span style={{fontSize:11,padding:"3px 8px",borderRadius:20,background:C.greenL,color:C.green,fontWeight:600,display:"inline-block",marginTop:4}}>Pagado</span>
                  </div>
                </div>
              </WhiteCard>
            ))}
          </div>
        )}

        {/* CONFIG */}
        {tab==="config"&&(
          <div style={{flex:1,overflowY:"auto",padding:16,paddingBottom:"calc(120px + env(safe-area-inset-bottom, 34px))"}}>
            {/* Avatar */}
            <div style={{textAlign:"center",marginBottom:24}}>
              <div style={{position:"relative",width:88,height:88,margin:"0 auto 8px"}}>
                {student.photo
                  ?<img src={student.photo} style={{width:88,height:88,borderRadius:"50%",objectFit:"cover",border:"3px solid "+C.blue2}}/>
                  :<div style={{width:88,height:88,borderRadius:"50%",background:"linear-gradient(135deg,"+C.blue2+","+C.blue3+")",display:"flex",alignItems:"center",justifyContent:"center",fontSize:28,fontWeight:800,color:C.white}}>{student.avatar}</div>
                }
                <label htmlFor="stuAvInput" style={{position:"absolute",bottom:0,right:0,width:28,height:28,borderRadius:"50%",background:C.blue2,border:"2px solid "+C.white,display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer"}}>
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke={C.white} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/><circle cx="12" cy="13" r="4"/></svg>
                </label>
                <input id="stuAvInput" type="file" accept="image/*" style={{display:"none"}} onChange={e=>handlePhotoFile(e,photo=>setStudent(prev=>({...prev,photo})))}/>
              </div>
              <div style={{fontSize:14,fontWeight:700,color:C.text}}>{student.name}</div>
              {student.photo&&<button onClick={()=>setStudent({...student,photo:null})} style={{background:"none",border:"none",cursor:"pointer",fontSize:12,color:C.mutedDark,textDecoration:"underline",marginTop:4}}>Eliminar foto</button>}
            </div>

            {/* Profile fields */}
            <WhiteCard style={{marginBottom:14}}>
              <div style={{fontSize:13,fontWeight:700,color:C.text,marginBottom:12}}>Datos personales</div>
              {[{l:"Nombre",v:student.name,k:"name"},{l:"Teléfono",v:student.phone||"",k:"phone"},{l:"Email",v:student.email||"",k:"email"}].map(f=>(
                <div key={f.k} style={{marginBottom:12}}>
                  <label style={{fontSize:12,color:C.blue2,fontWeight:700,display:"block",marginBottom:4}}>{f.l.toUpperCase()}</label>
                  <input value={f.v} onChange={e=>setStudent({...student,[f.k]:e.target.value})} style={{width:"100%",padding:"11px 14px",borderRadius:10,border:"1.5px solid "+C.border,fontSize:14,boxSizing:"border-box",color:C.text,background:C.bg,outline:"none"}}/>
                </div>
              ))}
              <button onClick={saveProfile} style={{width:"100%",padding:"12px",borderRadius:12,border:"none",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",color:C.white,fontSize:14,cursor:"pointer",fontWeight:700}}>Guardar cambios</button>
              {saveError==="error"&&(
                <div style={{marginTop:10,padding:10,borderRadius:10,background:"#FFEBEE",border:"1px solid #FFCDD2"}}>
                  <div style={{fontSize:12,color:"#C62828"}}>No pudimos guardar los cambios. Revisá tu conexión e intentá de nuevo.</div>
                </div>
              )}
            </WhiteCard>

            {/* Password */}
            <WhiteCard style={{marginBottom:14}}>
              <div style={{fontSize:13,fontWeight:700,color:C.text,marginBottom:12}}>🔒 Cambiar contraseña</div>
              {[{l:"Contraseña actual",v:oldPass,s:setOldPass,a:"current-password"},{l:"Nueva contraseña",v:newPass,s:setNewPass,a:"new-password"},{l:"Confirmar nueva",v:newPass2,s:setNewPass2,a:"new-password"}].map(f=>(
                <div key={f.l} style={{marginBottom:10}}>
                  <label style={{fontSize:12,color:C.blue2,fontWeight:700,display:"block",marginBottom:4}}>{f.l.toUpperCase()}</label>
                  <input type="password" autoComplete={f.a} aria-label={f.l} value={f.v} onChange={e=>{f.s(e.target.value);setPassResult(null);}} placeholder="••••••••" style={{width:"100%",padding:"11px 14px",borderRadius:10,border:"1.5px solid "+C.border,fontSize:14,boxSizing:"border-box",color:C.text,background:C.bg,outline:"none"}}/>
                </div>
              ))}
              {passResult&&(
                <div role="status" style={{marginBottom:10,padding:10,borderRadius:10,fontSize:12,background:passResult.ok?"#E8F5E9":"#FFEBEE",border:"1px solid "+(passResult.ok?"#C8E6C9":"#FFCDD2"),color:passResult.ok?"#2E7D32":"#C62828"}}>{passResult.message}</div>
              )}
              <button onClick={handleChangePassword} disabled={passBusy} style={{width:"100%",padding:"12px",borderRadius:12,border:"none",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",color:C.white,fontSize:14,cursor:passBusy?"default":"pointer",opacity:passBusy?0.6:1,fontWeight:700,marginTop:4}}>{passBusy?"Actualizando...":"Actualizar contraseña"}</button>
            </WhiteCard>

            <button onClick={onExit} style={{width:"100%",padding:"13px",borderRadius:12,border:"none",background:"#FFF0F0",color:"#D32F2F",fontSize:14,cursor:"pointer",fontWeight:700}}>Cerrar sesión</button>
          </div>
        )}
      </div>

      {/* Bottom nav */}
      <div style={{display:"flex",borderTop:"1px solid rgba(44,94,247,0.07)",background:C.white,paddingBottom:"env(safe-area-inset-bottom,4px)",position:"fixed",bottom:0,left:0,right:0,zIndex:100,boxShadow:"0 -2px 16px rgba(44,94,247,0.06)"}}>
        {tabs.map(t=>{
          const isActive=tab===t.id; const col=isActive?C.blue2:"#9BACCB";
          return (
            <button key={t.id} onClick={()=>setTab(t.id)} style={{flex:1,background:"none",border:"none",cursor:"pointer",display:"flex",flexDirection:"column",alignItems:"center",gap:3,padding:"8px 0 6px",position:"relative"}}>
              {isActive&&<div style={{position:"absolute",top:0,left:"50%",transform:"translateX(-50%)",width:28,height:3,borderRadius:"0 0 4px 4px",background:C.blue2}}></div>}
              {t.id==="chat"&&(unreadAlerts>0||unreadChatCount>0)&&<div style={{position:"absolute",top:6,right:"20%",width:8,height:8,borderRadius:"50%",background:"#FF4757",border:"1.5px solid #fff"}}></div>}
              <div style={{width:38,height:38,borderRadius:12,background:isActive?"linear-gradient(135deg,"+C.blueL+",#D0E4FF)":"transparent",display:"flex",alignItems:"center",justifyContent:"center",transition:"all 0.15s"}}>
                {t.icon(col)}
              </div>
              <span style={{fontSize:10,color:col,fontWeight:isActive?700:500,letterSpacing:0.1}}>{t.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
function OnboardingFlow({ onComplete, saveFailed }) {
  const [step,setStep]=useState(0);
  const [profName,setProfName]=useState("");
  const [profSport,setProfSport]=useState("");
  const [profSportCustom,setProfSportCustom]=useState("");
  const [profPhoto,setProfPhoto]=useState(null);
  const [profCountry,setProfCountry]=useState("");
  const [courts,setCourts]=useState([]);
  const [cName,setCName]=useState(""); const [cCity,setCCity]=useState("");
  const [packages,setPackages]=useState([]);
  const [pType,setPType]=useState(""); const [pQty,setPQty]=useState(""); const [pPrice,setPPrice]=useState(""); const [pNameOnboard,setPNameOnboard]=useState("");
  const [packErr,setPackErr]=useState(null); // "type" | "qty" | "price" — first blocking field after the name; display only

  const COUNTRIES=[
    {code:"PY",name:"Paraguay",currency:"₲",currencyName:"Guaraní"},
    {code:"AR",name:"Argentina",currency:"$",currencyName:"Peso argentino"},
    {code:"UY",name:"Uruguay",currency:"$U",currencyName:"Peso uruguayo"},
    {code:"BR",name:"Brasil",currency:"R$",currencyName:"Real"},
    {code:"CL",name:"Chile",currency:"$",currencyName:"Peso chileno"},
    {code:"CO",name:"Colombia",currency:"$",currencyName:"Peso colombiano"},
    {code:"MX",name:"México",currency:"$",currencyName:"Peso mexicano"},
    {code:"PE",name:"Perú",currency:"S/",currencyName:"Sol"},
    {code:"US",name:"Estados Unidos",currency:"$",currencyName:"Dólar"},
    {code:"ES",name:"España",currency:"€",currencyName:"Euro"},
    {code:"OTHER",name:"Otro país",currency:"$",currencyName:"Moneda local"},
  ];
  const selectedCountry=COUNTRIES.find(c=>c.code===profCountry)||null;

  // Onboarding visual tokens, shared by every step so the screens can't drift apart:
  // field, label, title block, option/chip, "+ Agregar" and footer button.
  const iS={width:"100%",height:52,padding:"0 16px",borderRadius:14,border:"1.5px solid rgba(255,255,255,0.3)",fontSize:16,boxSizing:"border-box",background:"rgba(255,255,255,0.16)",color:"#fff",outline:"none"};
  const lS={fontSize:12,color:"rgba(255,255,255,0.75)",fontWeight:700,display:"block",marginBottom:8,letterSpacing:0.5,textAlign:"center"};
  const titleBlock=(title,subtitle)=>(
    <div style={{textAlign:"center",marginBottom:24}}>
      <div style={{fontSize:"clamp(30px, 9vw, 40px)",fontWeight:900,color:"#fff",letterSpacing:-0.5,lineHeight:1.1,marginBottom:8}}>{title}</div>
      <div style={{fontSize:15,color:"rgba(255,255,255,0.8)"}}>{subtitle}</div>
    </div>
  );
  const optS=on=>({border:"1.5px solid "+(on?"#65CE5A":"rgba(255,255,255,0.45)"),background:on?"#65CE5A":"rgba(255,255,255,0.06)",color:"#fff",cursor:"pointer",fontWeight:on?700:500,boxShadow:on?"0 2px 8px rgba(0,0,0,0.15)":"none"});
  const addBtnS={height:52,padding:"0 18px",borderRadius:14,border:"none",background:"#fff",color:"#1565C0",fontSize:14,cursor:"pointer",fontWeight:800,flexShrink:0};
  const footBtnS={height:52,borderRadius:14,fontSize:15,cursor:"pointer",fontWeight:800};

  // "+ Agregar" flags the first blocking field (name → type → combo qty → price): bring the coach straight to it.
  const packNameRef=useRef(null); const packTypeRef=useRef(null); const packQtyRef=useRef(null); const packPriceRef=useRef(null);
  useEffect(()=>{
    if(step!==2) return;
    const el=pNameOnboard===null?packNameRef.current
      :packErr==="type"?packTypeRef.current?.querySelector("button")
      :packErr==="qty"?packQtyRef.current
      :packErr==="price"?packPriceRef.current?.querySelector("input")
      :null;
    if(el){el.focus();el.scrollIntoView({block:"center",behavior:"smooth"});}
  },[step,pNameOnboard,packErr]);
  const fieldErr=(id,text)=>(
    <div id={id} role="alert" style={{display:"flex",alignItems:"center",gap:8,marginTop:8,background:"#fff",color:"#C62828",borderRadius:10,padding:"9px 12px",fontSize:13,fontWeight:700,textAlign:"left",boxShadow:"0 2px 8px rgba(0,0,0,0.18)"}}>
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#C62828" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{flexShrink:0}}><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>
      {text}
    </div>
  );

  const steps=[
    {title:"Tu perfil",subtitle:"Contanos sobre vos",icon:"👤"},
    {title:"Tus canchas",subtitle:"¿Dónde dás clases?",icon:"🏟"},
    {title:"Tus paquetes",subtitle:"¿Cómo cobrás?",icon:"💳"},
    {title:"¡Todo listo!",subtitle:"Ya podés empezar",icon:"🎉"},
  ];

  return (
    <div className="izi-ob" style={{minHeight:"100vh",background:"linear-gradient(160deg,#1565C0,#2196F3)",display:"flex",flexDirection:"column",padding:"32px 24px 24px",boxSizing:"border-box",
      // Steps 0–2 have a fixed footer: reserve its height (+ iPhone safe area) so no content hides behind it.
      ...(step<3?{paddingBottom:"calc(104px + env(safe-area-inset-bottom,0px))"}:{})}}>
      {/* All onboarding fields: typed value white (inline), placeholder white at lower opacity and hidden on focus
          (same behaviour as Auth), brighter border on focus, error state for the package name. Select options get
          dark text so the native dropdown list stays readable. */}
      <style>{`.izi-ob input::placeholder{color:rgba(255,255,255,0.75);opacity:1;font-size:14px;letter-spacing:0.3px}.izi-ob input:focus::placeholder{color:transparent}.izi-ob input:focus,.izi-ob select:focus{border-color:rgba(255,255,255,0.9)!important}.izi-ob .ob-err,.izi-ob .ob-err:focus,.izi-ob .ob-err-wrap input,.izi-ob .ob-err-wrap input:focus{border-color:#FF8A80!important;box-shadow:0 0 0 3px rgba(255,82,82,0.45)}.izi-ob select option{color:#0D1B4B}`}</style>
      {/* Shared header: same logo on every step; the progress track only on steps 0–2. */}
      <div style={{textAlign:"center",marginBottom:24}}>
        <img src="/izicoach-logo.png" alt="izicoach" style={{width:96,height:"auto",display:"block",margin:"0 auto 16px"}}/>
        {step<3&&(
          <div style={{display:"flex",gap:6,justifyContent:"center",background:"rgba(255,255,255,0.14)",borderRadius:12,padding:"10px 14px",maxWidth:240,margin:"0 auto"}}>
            {steps.slice(0,3).map((_,i)=>(
              <div key={i} style={{height:4,borderRadius:2,background:i<=step?"#fff":"rgba(255,255,255,0.3)",flex:1,transition:"background 0.3s"}}></div>
            ))}
          </div>
        )}
      </div>

      {/* Step 0 — Profile */}
      {step===0&&(
        <div style={{flex:1,display:"flex",flexDirection:"column"}}>
          {titleBlock("Tu Perfil","Contanos quién sos")}
          {/* Avatar upload */}
          <div style={{textAlign:"center",marginBottom:24}}>
            <div style={{position:"relative",width:88,height:88,margin:"0 auto"}}>
              {profPhoto
                ?<img src={profPhoto} style={{width:88,height:88,borderRadius:"50%",objectFit:"cover",border:"3px solid rgba(255,255,255,0.5)"}}/>
                :<div style={{width:88,height:88,borderRadius:"50%",background:"rgba(255,255,255,0.16)",border:"2px dashed rgba(255,255,255,0.55)",boxSizing:"border-box",display:"flex",alignItems:"center",justifyContent:"center"}}>
                  <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.9)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/><circle cx="12" cy="13" r="4"/></svg>
                </div>
              }
              <label htmlFor="obAvInput" aria-label="Subir foto" style={{position:"absolute",bottom:0,right:0,width:30,height:30,borderRadius:"50%",background:"#65CE5A",border:"2px solid #fff",boxShadow:"0 2px 6px rgba(0,0,0,0.2)",display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer"}}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/><circle cx="12" cy="13" r="4"/></svg>
              </label>
              <input id="obAvInput" type="file" accept="image/*" style={{display:"none"}} onChange={e=>handlePhotoFile(e,setProfPhoto)}/>
            </div>
            <div style={{fontSize:12,color:"rgba(255,255,255,0.6)",marginTop:8}}>Subí tu foto (opcional)</div>
          </div>
          <div style={{marginBottom:18}}><input aria-label="Tu nombre" value={profName} onChange={e=>setProfName(e.target.value)} placeholder="TU NOMBRE" style={iS}/></div>
          <div style={{marginBottom:14}}>
            <label style={lS}>DEPORTE / ESPECIALIDAD</label>
            <div style={{display:"flex",flexWrap:"wrap",gap:8,marginBottom:profSport==="Otras"?10:0}}>
              {["Tenis","Padel","Squash","Fútbol","Volley","Karate","Golf","Natación","Otras"].map(sport=>(
                <button key={sport} onClick={()=>setProfSport(sport)} aria-pressed={profSport===sport} style={{padding:"9px 16px",borderRadius:22,fontSize:14,...optS(profSport===sport)}}>
                  {sport}
                </button>
              ))}
            </div>
            {profSport==="Otras"&&(
              <input aria-label="Especificá tu deporte" value={profSportCustom||""} onChange={e=>setProfSportCustom(e.target.value)} placeholder="ESPECIFICÁ TU DEPORTE" style={{...iS,marginTop:8}}/>
            )}
          </div>
          <div style={{marginBottom:12}}>
            <div style={{position:"relative"}}>
              <select aria-label="País" value={profCountry} onChange={e=>{setProfCountry(e.target.value);const c=COUNTRIES.find(x=>x.code===e.target.value);if(c){setCUR(c.currency);}}} style={{...iS,cursor:"pointer",appearance:"none",WebkitAppearance:"none",paddingRight:40,...(profCountry?{fontSize:16}:{fontSize:14,color:"rgba(255,255,255,0.75)",letterSpacing:0.3})}}>
              <option value="" disabled>SELECCIONÁ TU PAÍS</option>
              {COUNTRIES.map(c=><option key={c.code} value={c.code}>{c.name+" — "+c.currency+" ("+c.currencyName+")"}</option>)}
            </select>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.85)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{position:"absolute",right:16,top:"50%",transform:"translateY(-50%)",pointerEvents:"none"}}><path d="M6 9l6 6 6-6"/></svg>
            </div>
            {selectedCountry&&<div style={{marginTop:8,fontSize:12,color:"rgba(255,255,255,0.8)",textAlign:"center"}}>
              {"💰 Moneda: "+selectedCountry.currency+" · "+selectedCountry.currencyName}
            </div>}
          </div>
        </div>
      )}

      {/* Step 1 — Courts */}
      {step===1&&(
        <div style={{flex:1,display:"flex",flexDirection:"column"}}>
          {titleBlock("Tus Canchas","¿Dónde dás clases?")}
          {courts.length>0&&(
            <div style={{marginBottom:16}}>
              {courts.map(c=>(
                <div key={c.id} style={{display:"flex",alignItems:"center",gap:10,background:"rgba(255,255,255,0.15)",borderRadius:12,padding:"10px 14px",marginBottom:8}}>
                  <span style={{fontSize:18}}>🏟</span>
                  <div style={{flex:1}}><div style={{fontWeight:700,color:"#fff",fontSize:14}}>{c.name}</div>{c.city&&<div style={{fontSize:12,color:"rgba(255,255,255,0.7)"}}>{c.city}</div>}</div>
                  <button onClick={()=>setCourts(p=>p.filter(x=>x.id!==c.id))} style={{background:"rgba(255,255,255,0.2)",border:"none",borderRadius:"50%",width:26,height:26,cursor:"pointer",color:"#fff",fontSize:14,display:"flex",alignItems:"center",justifyContent:"center"}}>×</button>
                </div>
              ))}
            </div>
          )}
          <div style={{display:"flex",gap:8,marginBottom:12}}>
            <input aria-label="Nombre de la cancha" value={cName} onChange={e=>setCName(e.target.value)} placeholder="CANCHA" style={{...iS,flex:1,minWidth:0}}/>
            <button onClick={()=>{if(!cName.trim())return;setCourts(p=>[...p,{id:Date.now(),name:cName.trim()}]);setCName("");}} style={addBtnS}>+ Agregar</button>
          </div>
        </div>
      )}

      {/* Step 2 — Packages */}
      {step===2&&(
        <div style={{flex:1,display:"flex",flexDirection:"column"}}>
          {titleBlock("Tus Paquetes","¿Cómo cobrás tus clases?")}
          {packages.length>0&&(
            <div style={{marginBottom:16}}>
              {packages.map(p=>(
                <div key={p.id} style={{display:"flex",alignItems:"center",gap:10,background:"rgba(255,255,255,0.15)",borderRadius:12,padding:"10px 14px",marginBottom:8}}>
                  <span style={{fontSize:18}}>{p.type==="individual"?"🎯":p.type==="combo"?"📦":"📅"}</span>
                  <div style={{flex:1}}><div style={{fontWeight:700,color:"#fff",fontSize:14}}>{p.name||(p.type==="individual"?"Individual":p.type==="combo"?"Combo "+p.qty+" clases":"Mensual")}</div><div style={{fontSize:12,color:"rgba(255,255,255,0.7)"}}>{fmtMoneyShort(p.price)}</div></div>
                  <button onClick={()=>setPackages(pr=>pr.filter(x=>x.id!==p.id))} style={{background:"rgba(255,255,255,0.2)",border:"none",borderRadius:"50%",width:26,height:26,cursor:"pointer",color:"#fff",fontSize:14,display:"flex",alignItems:"center",justifyContent:"center"}}>×</button>
                </div>
              ))}
            </div>
          )}
          <div style={{marginBottom:12}}>
            <label htmlFor="obPackName" style={lS}>NOMBRE DEL PAQUETE *</label>
            {/* Error state = pNameOnboard===null (set by "+ Agregar"); typing clears it. */}
            <input id="obPackName" ref={packNameRef} value={pNameOnboard} onChange={e=>setPNameOnboard(e.target.value)} className={pNameOnboard===null?"ob-err":undefined} aria-invalid={pNameOnboard===null} aria-describedby={pNameOnboard===null?"obPackNameErr":undefined} style={iS}/>
            {pNameOnboard===null&&fieldErr("obPackNameErr","Ingresá un nombre para el paquete")}
          </div>
          {/* No type preselected: the coach must pick one. */}
          <span id="obPackTypeLbl" style={lS}>ELEGIR EL TIPO DE CLASE</span>
          <div ref={packTypeRef} role="group" aria-labelledby="obPackTypeLbl" aria-describedby={packErr==="type"?"obPackTypeErr":undefined} style={{display:"flex",gap:8,marginBottom:packErr==="type"?0:14}}>
            {[["individual","🎯"],["combo","📦"],["mensual","📅"]].map(([k,ic])=>(
              <button key={k} onClick={()=>{setPType(k);setPackErr(x=>x==="type"?null:x);}} aria-pressed={pType===k} className={packErr==="type"?"ob-err":undefined} style={{flex:1,minWidth:0,padding:"10px 2px",borderRadius:14,fontSize:"clamp(11px, 3.5vw, 13px)",whiteSpace:"nowrap",...optS(pType===k)}}>{ic+" "+k.charAt(0).toUpperCase()+k.slice(1)}</button>
            ))}
          </div>
          {packErr==="type"&&<div style={{marginBottom:14}}>{fieldErr("obPackTypeErr","Elegí el tipo de clase")}</div>}
          {pType==="combo"&&(
            <div style={{marginBottom:12}}>
              <label htmlFor="obPackQty" style={lS}>CANTIDAD DE CLASES</label>
              <input id="obPackQty" ref={packQtyRef} value={pQty} onChange={e=>{setPQty(e.target.value);setPackErr(x=>x==="qty"?null:x);}} type="text" inputMode="numeric" pattern="[0-9]*" className={packErr==="qty"?"ob-err":undefined} aria-invalid={packErr==="qty"} aria-describedby={packErr==="qty"?"obPackQtyErr":undefined} style={iS}/>
              {packErr==="qty"&&fieldErr("obPackQtyErr","Ingresá la cantidad de clases")}
            </div>
          )}
          <div style={{display:"flex",gap:8,marginBottom:packErr==="price"?8:20,alignItems:"flex-end"}}>
            {/* Wrapping <label> = accessible name for MoneyInput (shared component, left untouched). */}
            <label ref={packPriceRef} className={packErr==="price"?"ob-err-wrap":undefined} style={{flex:1,minWidth:0,display:"block"}}>
              <span style={lS}>PRECIO ({selectedCountry?.currency||getCUR()})</span>
              {/* " ": MoneyInput falls back to a "0" placeholder when given an empty one — the field must look empty. */}
              <MoneyInput value={parseInt(pPrice)||0} onChange={v=>{setPPrice(v);setPackErr(x=>x==="price"?null:x);}} placeholder=" " style={iS}/>
            </label>
            <button onClick={()=>{
              // Same rules as before (name always; qty only for combo via isValidComboQty; price always), plus a
              // type now that none is preselected — checked in form order and shown inline, one error at a time.
              if(!pNameOnboard||!pNameOnboard.trim()){setPNameOnboard(null);setPackErr(null);return;}
              if(!pType){setPackErr("type");return;}
              if(pType==="combo"&&!isValidComboQty(pQty)){setPackErr("qty");return;}
              if(!pPrice){setPackErr("price");return;}
              const qty=pType==="combo"?parseInt(pQty):null;
              setPackages(p=>[...p,{id:Date.now(),name:pNameOnboard.trim(),type:pType,qty,price:parseInt(pPrice)}]);
              setPPrice("");setPQty("");setPNameOnboard("");setPType("");setPackErr(null);
            }} style={addBtnS}>+ Agregar</button>
          </div>
          {packErr==="price"&&<div style={{marginBottom:20}}>{fieldErr("obPackPriceErr","Ingresá el precio")}</div>}
        </div>
      )}

      {/* Step 3 — Done */}
      {step===3&&(
        <div style={{flex:1,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",textAlign:"center"}}>
          <div style={{fontSize:72,marginBottom:16}}>🎉</div>
          <div style={{fontSize:26,fontWeight:900,color:"#fff",marginBottom:8}}>{"¡Todo listo"+(profName?" "+profName.split(" ")[0]:"")+"!"}</div>
          <div style={{fontSize:15,color:"rgba(255,255,255,0.8)",marginBottom:12,lineHeight:1.6}}>Tu cuenta está configurada.</div>
          <div style={{background:"rgba(255,255,255,0.15)",borderRadius:16,padding:"16px 20px",marginBottom:32,width:"100%",boxSizing:"border-box"}}>
            {[
              profCountry?`🌍 ${COUNTRIES.find(c=>c.code===profCountry)?.name} · ${selectedCountry?.currency} (${selectedCountry?.currencyName})`:null,
              courts.length>0?`🏟 ${courts.length} cancha${courts.length>1?"s":""} configurada${courts.length>1?"s":""}`:null,
              packages.length>0?`💳 ${packages.length} paquete${packages.length>1?"s":""} creado${packages.length>1?"s":""}`:null,
              "📲 Podés invitar alumnos con tu link",
            ].filter(Boolean).map((item,i,arr)=>(
              <div key={i} style={{fontSize:14,color:"rgba(255,255,255,0.9)",padding:"6px 0",borderBottom:i<arr.length-1?"1px solid rgba(255,255,255,0.15)":"none",textAlign:"left"}}>{item}</div>
            ))}
          </div>
          {saveFailed&&<div style={{background:"rgba(229,57,53,0.3)",borderRadius:10,padding:"10px 14px",fontSize:13,color:"#FFCDD2",marginBottom:16,width:"100%",boxSizing:"border-box"}}>No pudimos guardar tu perfil. Tus datos siguen acá — probá de nuevo.</div>}
          <button onClick={()=>onComplete({name:profName,sport:profSport==="Otras"?profSportCustom||"Otras":profSport,photo:profPhoto,courts,packages,country:profCountry,currency:selectedCountry?.currency||"₲"})} style={{width:"100%",padding:"18px",borderRadius:16,border:"none",background:"#fff",color:"#1565C0",fontSize:16,cursor:"pointer",fontWeight:900,marginBottom:12}}>
            {saveFailed?"🔁 Reintentar":"🚀 Crear mi primera clase"}
          </button>
          <button onClick={()=>onComplete({name:profName,sport:profSport,photo:profPhoto,courts,packages,skipToHome:true,country:profCountry,currency:selectedCountry?.currency||"₲"})} style={{background:"none",border:"none",cursor:"pointer",color:"rgba(255,255,255,0.6)",fontSize:13}}>
            Ir al dashboard →
          </button>
        </div>
      )}

      {/* Fixed footer for steps 0–2: always visible while the step content scrolls; respects the iPhone safe area.
          The buttons and their handlers are the ones each step had before, unchanged. */}
      {step<3&&(
        <div style={{position:"fixed",left:0,right:0,bottom:0,zIndex:20,padding:"14px 24px calc(14px + env(safe-area-inset-bottom,0px))",background:"linear-gradient(180deg,rgba(30,136,229,0.92),#1E88E5)",boxShadow:"0 -6px 20px rgba(13,71,161,0.25)",backdropFilter:"blur(6px)",WebkitBackdropFilter:"blur(6px)"}}>
          <div style={{display:"flex",gap:10,maxWidth:520,margin:"0 auto"}}>
            {step===0&&(
              <button onClick={()=>{if(!profName.trim()||!profCountry)return;setStep(1);}} style={{...footBtnS,width:"100%",border:"none",background:(profName.trim()&&profCountry)?"#fff":"rgba(255,255,255,0.3)",color:(profName.trim()&&profCountry)?"#1565C0":"rgba(255,255,255,0.5)"}}>Siguiente →</button>
            )}
            {step===1&&<>
              <button onClick={()=>setStep(2)} style={{...footBtnS,flex:1,border:"2px solid rgba(255,255,255,0.3)",background:"transparent",color:"rgba(255,255,255,0.7)",fontSize:14,fontWeight:700}}>Saltar</button>
              <button onClick={()=>setStep(2)} style={{...footBtnS,flex:2,border:"none",background:"#fff",color:"#1565C0"}}>Siguiente →</button>
            </>}
            {step===2&&<>
              <button onClick={()=>setStep(3)} style={{...footBtnS,flex:1,border:"2px solid rgba(255,255,255,0.3)",background:"transparent",color:"rgba(255,255,255,0.7)",fontSize:14,fontWeight:700}}>Saltar</button>
              <button onClick={()=>setStep(3)} style={{...footBtnS,flex:2,border:"none",background:"#fff",color:"#1565C0"}}>Siguiente →</button>
            </>}
          </div>
        </div>
      )}
    </div>
  );
}

// First-run home (no students and no classes yet): one primary step (create a class), two follow-up steps
// and a tip. Same actions as before (onNewClass / onNewStudent) plus opening Configuración (same as the
// header gear). The app container already reserves the fixed NavBar + safe area; 24px is just breathing room.
function EmptyDashboard({ onNewClass, onNewStudent, onConfig, coachName }) {
  const firstName=(coachName||"").trim().split(/\s+/)[0];
  const greeting=firstName&&firstName!=="Coach"?"¡Bienvenido, "+firstName+"!":"¡Bienvenido a izicoach!";
  const ico=(d,size=20)=>(<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{d}</svg>);
  const icCalendarPlus=ico(<><rect x="3" y="4" width="18" height="17" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="12" y1="13" x2="12" y2="18"/><line x1="9.5" y1="15.5" x2="14.5" y2="15.5"/></>,22);
  const icUserPlus=ico(<><path d="M16 21v-2a4 4 0 00-4-4H6a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="19" y1="8" x2="19" y2="14"/><line x1="16" y1="11" x2="22" y2="11"/></>);
  const icGear=ico(<><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></>);
  const icChevron=ico(<polyline points="9 18 15 12 9 6"/>,18);
  const icPlus=ico(<><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></>,18);
  const icBulb=ico(<><path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 00-4 12.7c.6.5 1 1.3 1 2.3h6c0-1 .4-1.8 1-2.3A7 7 0 0012 2z"/></>,18);
  const num=(n,primary)=>(<span style={{width:22,height:22,borderRadius:"50%",background:primary?C.green:C.blueL,color:primary?C.white:C.blue2,fontSize:11,fontWeight:800,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>{n}</span>);
  const tile=(icon,size=40)=>(<div className="izi-home-tile" style={{width:size,height:size,borderRadius:12,background:C.blueL,color:C.blue2,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>{icon}</div>);
  const cardS={background:C.white,borderRadius:16,border:"1px solid rgba(26,61,181,0.10)"};
  return (
    <div className="izi-home" style={{flex:1,overflowY:"auto",background:C.bg,textAlign:"left",paddingBottom:24}}>
      {/* Narrow phones: step 2/3 drop their icon tile so titles never get cut. */}
      <style>{`@media (max-width:340px){.izi-home .izi-home-step .izi-home-tile{display:none!important}}`}</style>
      <div style={{background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",padding:"20px 16px 40px",flexShrink:0}}>
        <div style={{maxWidth:520,margin:"0 auto"}}>
          <div style={{fontSize:21,fontWeight:800,color:C.white,marginBottom:4}}>{greeting}</div>
          <div style={{fontSize:14,color:"rgba(255,255,255,0.78)"}}>Seguí estos pasos para empezar</div>
        </div>
      </div>
      <div style={{padding:"0 14px",marginTop:-24,maxWidth:548,marginLeft:"auto",marginRight:"auto",boxSizing:"border-box"}}>
        {/* Step 1 — primary action */}
        <div style={{...cardS,padding:16}}>
          <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:12}}>
            {num(1,true)}
            <span style={{fontSize:11,fontWeight:800,letterSpacing:0.5,color:"#3B8A33",textTransform:"uppercase"}}>Empezá por acá</span>
          </div>
          <div style={{display:"flex",gap:12,alignItems:"center",marginBottom:14}}>
            {tile(icCalendarPlus,44)}
            <div style={{minWidth:0}}>
              <div style={{fontSize:16,fontWeight:800,color:C.text}}>Creá tu primera clase</div>
              <div style={{fontSize:12,color:C.mutedDark,marginTop:2}}>Días, horario, cancha y alumnos</div>
            </div>
          </div>
          <button onClick={onNewClass} style={{width:"100%",height:48,borderRadius:14,border:"none",background:C.green,color:C.white,fontSize:15,fontWeight:800,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:8}}>{icPlus}Crear clase</button>
        </div>

        <div style={{fontSize:11,fontWeight:800,letterSpacing:0.5,color:C.mutedDark,textTransform:"uppercase",margin:"18px 4px 8px"}}>Después</div>
        {/* Step 2 — whole row is the button */}
        <button onClick={onNewStudent} className="izi-home-step" style={{...cardS,width:"100%",display:"flex",alignItems:"center",gap:12,padding:14,cursor:"pointer",textAlign:"left"}}>
          {num(2)}
          {tile(icUserPlus)}
          <div style={{flex:1,minWidth:0}}>
            <div style={{fontSize:14,fontWeight:800,color:C.text}}>Agregá un alumno</div>
            <div style={{fontSize:12,color:C.mutedDark}}>Cargalo vos en segundos</div>
          </div>
          <span style={{color:"#9BACCB",display:"flex"}}>{icChevron}</span>
        </button>
        {/* Step 3 — Configuración (same as the header gear: opens on Perfil) */}
        <div className="izi-home-step" style={{...cardS,padding:14,marginTop:10}}>
          <div style={{display:"flex",alignItems:"center",gap:12}}>
            {num(3)}
            {tile(icGear)}
            <div style={{flex:1,minWidth:0}}>
              <div style={{fontSize:14,fontWeight:800,color:C.text}}>Configurá canchas y paquetes</div>
              <div style={{fontSize:12,color:C.mutedDark}}>Así creás clases más rápido</div>
            </div>
          </div>
          <button onClick={onConfig} style={{width:"100%",height:44,marginTop:12,borderRadius:14,border:"1.5px solid rgba(26,61,181,0.25)",background:C.white,color:C.blue2,fontSize:14,fontWeight:800,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:4}}>Ir a Configuración{icChevron}</button>
        </div>

        {/* Tip */}
        <div style={{display:"flex",gap:10,alignItems:"flex-start",margin:"16px 4px 0",padding:12,borderRadius:14,border:"1px dashed rgba(26,61,181,0.25)"}}>
          <span style={{color:C.blue2,display:"flex",marginTop:1}}>{icBulb}</span>
          <div style={{fontSize:13,color:"#44506F",lineHeight:1.5}}>Cargá tus canchas y paquetes para crear clases más rápido.</div>
        </div>
      </div>
    </div>
  );
}
function StudentRegisterScreen({ coachName, onComplete }) {
  const [name,setName]=useState("");
  const [email,setEmail]=useState("");
  const [phone,setPhone]=useState("");
  const [sport,setSport]=useState("");
  const [pass,setPass]=useState("");
  const iS={width:"100%",padding:"14px 16px",borderRadius:14,border:"none",fontSize:14,boxSizing:"border-box",background:"rgba(255,255,255,0.18)",color:"#fff",outline:"none",marginBottom:12};
  return (
    <div style={{minHeight:"100%",background:"linear-gradient(160deg,#1565C0,#2196F3)",display:"flex",flexDirection:"column",padding:"32px 24px 32px"}}>
      <div style={{textAlign:"center",marginBottom:28}}>
        <div style={{fontSize:22,fontWeight:900,color:"#fff",letterSpacing:-1,marginBottom:8}}>izi<span style={{color:"#90CAF9"}}>coach</span></div>
        <div style={{background:"rgba(255,255,255,0.15)",borderRadius:16,padding:"12px 20px",display:"inline-block"}}>
          <div style={{fontSize:13,color:"rgba(255,255,255,0.8)"}}>Te invita</div>
          <div style={{fontSize:18,fontWeight:800,color:"#fff"}}>🎓 {coachName}</div>
        </div>
      </div>

      <div style={{fontSize:20,fontWeight:900,color:"#fff",marginBottom:4}}>Crear tu cuenta</div>
      <div style={{fontSize:13,color:"rgba(255,255,255,0.7)",marginBottom:24}}>Registrate para ver tus clases, pagos y chatear con tu entrenador</div>

      <input value={name} onChange={e=>setName(e.target.value)} placeholder="Tu nombre completo *" style={iS}/>
      <input value={email} onChange={e=>setEmail(e.target.value)} placeholder="Email *" type="email" style={iS}/>
      <input value={phone} onChange={e=>setPhone(e.target.value)} placeholder="Teléfono" type="tel" style={iS}/>
      <input value={sport} onChange={e=>setSport(e.target.value)} placeholder="Deporte (ej: Tenis, Fútbol...)" style={iS}/>
      <input value={pass} onChange={e=>setPass(e.target.value)} placeholder="Contraseña *" type="password" style={iS}/>

      <button onClick={()=>{
        if(!name.trim()||!email.trim()||!pass.trim()) return;
        onComplete({name:name.trim(),email:email.trim(),phone:phone.trim(),sport:sport.trim()});
      }} style={{width:"100%",padding:"16px",borderRadius:14,border:"none",background:(name&&email&&pass)?"#fff":"rgba(255,255,255,0.3)",color:(name&&email&&pass)?"#1565C0":"rgba(255,255,255,0.5)",fontSize:15,cursor:"pointer",fontWeight:900,marginTop:8}}>
        🚀 Unirme a las clases
      </button>

      <div style={{marginTop:20,background:"rgba(255,255,255,0.1)",borderRadius:12,padding:"12px 14px"}}>
        <div style={{fontSize:12,color:"rgba(255,255,255,0.8)",lineHeight:1.6}}>
          ✓ Vas a poder ver tus clases y horarios{"\n"}
          ✓ Chatear con tu entrenador{"\n"}
          ✓ Ver tu estado de pagos y asistencia
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const ls=(key,def)=>{try{const v=localStorage.getItem(key);return v?JSON.parse(v):def;}catch{return def;}};
  // Identity (user/mode/onboarded/etc.) lives in AuthProvider (Fase D) — App only
  // consumes it. Local names kept identical to the pre-Fase-D local state so the
  // rest of this file (reads and writes alike) didn't need to change.
  const {
    user,mode,onboarded,loadingAuth,checkingProfile,onboardingSaveFailed,
    accountStatus,accountStatusError,accountStatusRef,refreshAccountStatus,
    setMode:setModeP,setOnboarded:setOnboardedP,
    setCheckingProfile,setOnboardingSaveFailed,
    resolveSession,reresolve,resolvedUserIdRef,registerStudentFromInvite,loginStudentFromInvite,logout:authLogout,
    lifecycleTokenRef,acceptMyPendingInvite,acceptInviteCode,
  }=useAuth();
  // Bug #3 — last explicit invite acceptance failed (error / malformed / rejected code): shown on the
  // pending-invite screen so the user can retry. Cleared at the start of every attempt.
  const [inviteAcceptFailed,setInviteAcceptFailed]=useState(false);
  // Account Access Control Phase C.1 — true only once identity resolution
  // confirmed this specific identity is unrestricted. Used below to gate every
  // effect that reads/writes messages/coach_data/Realtime, so none of them ever
  // fire for a blocked/deactivated coach or a blocked student — mode alone
  // ("coach"/"student_portal") is not enough post-Phase-C.1, since a
  // blocked/deactivated coach and a blocked student both keep their normal mode.
  const isCoachOperational=mode==="coach"&&accountStatus?.coach==="active";
  const isStudentOperational=mode==="student_portal"&&accountStatus?.student==="active";
  const [showInvite,setShowInvite]=useState(false);
  const [inviteTarget,setInviteTarget]=useState(null);
  const [tab,setTab]=useState("dashboard");
  const [financeTab,setFinanceTab]=useState("payments");
  // Business data (students/classes/courts/packages/families/expenses) must never
  // hydrate from localStorage at mount — that key is global per browser, not scoped
  // to a coach, so a stale value here can belong to whoever was last signed in on
  // this device. It only gets populated once resolveSession has confirmed a coachId
  // and either loaded that coach's own data or established there is none yet.
  const [students,setStudentsRaw]=useState([]);
  const [classes,setClassesRaw]=useState([]);
  const [showNewClass,setShowNewClass]=useState(false);
  const [showNewStudent,setShowNewStudent]=useState(false);
  const [chatTarget,setChatTarget]=useState(null);
  const [tick,setTick]=useState(0);
  useEffect(()=>{
    const interval=setInterval(()=>setTick(t=>t+1),1800000); // re-render every 30 min
    return ()=>clearInterval(interval);
  },[]);
  const [unreadChats,setUnreadChats]=useState({});

  // Subscribe to unread messages
  useEffect(()=>{
    // Account Access Control Phase C.1 — must not read messages or open a
    // Realtime channel for a blocked/deactivated coach (decisions 9/14).
    if(!user?.id||!isCoachOperational) return;
    // Load unread counts
    supabase.from("messages").select("student_id").eq("coach_id",user.id).eq("read",false).eq("from_coach",false)
      .then(({data})=>{
        const counts={};
        (data||[]).forEach(m=>{const k=String(m.student_id);counts[k]=(counts[k]||0)+1;});
        setUnreadChats(counts);
      });
    // Realtime subscription for new messages
    const channel=supabase.channel("coach_inbox_"+user.id)
      .on("postgres_changes",{event:"INSERT",schema:"public",table:"messages",filter:`coach_id=eq.${user.id}`},(payload)=>{
        if(!payload.new.from_coach){
          setUnreadChats(p=>({...p,[String(payload.new.student_id)]:(p[String(payload.new.student_id)]||0)+1}));
        }
      }).subscribe();
    return ()=>supabase.removeChannel(channel);
  },[user?.id,isCoachOperational]);
  const [showConfig,setShowConfig]=useState(false);
  const [configInitialTab,setConfigInitialTab]=useState(null);
  const [courts,setCourtsRaw]=useState([]);
  const [packages,setPackagesRaw]=useState([]);
  const [families,setFamiliesRaw]=useState([]);
  // E3: arranca vacío, igual que students/classes/etc — izi_profile deja de
  // ser fuente de hidratación (era global al navegador, no scoped por coach).
  // Supabase (loadData / handleOnboardingComplete) es la única fuente real.
  const [coachProfile,setCoachProfileRaw]=useState({name:"Coach",sport:"",photo:null});
  const [expenses,setExpensesRaw]=useState([]);
  // True only once the active identity's own data has been loaded — for a coach,
  // a successful reconcileCoachData (rows, or confirmed zero); coach_new never sets
  // it (onboarding needs no business data) — so nothing is treated as loaded, and
  // no write is enabled, before a real read for the authenticated coach.
  const [dataReady,setDataReady]=useState(false);
  // TEMPORARY (Fase B, P0) — distinguishes "loadData confirmed real failure"
  // from "loadData confirmed a legitimately empty account", which dataReady
  // alone can't express. Must disappear in Fase E, replaced by CoachDataProvider's
  // idle|loading|ready|error. Do not build anything permanent on top of this.
  const [dataLoadFailed,setDataLoadFailed]=useState(false);
  // onboardingSaveFailed: true only when handleOnboardingComplete's coaches
  // upsert failed. Purely a display flag for OnboardingFlow's retry banner;
  // does not gate auth/data state the way dataReady/dataLoadFailed do.
  // Lives in AuthProvider (Fase D) — destructured above.

  // activeIdentityRef always reflects the identity (user?.id) as of the most
  // recent hydration-effect invocation, updated synchronously as its first line
  // — so a loadData/loadStudentPortalData call started for a superseded identity
  // can tell, after its await, that it's no longer current and must not call
  // any setter. hydratedIdentityRef records which identity dataReady/dataLoadFailed
  // actually settled for. dataReady/dataLoadFailed alone say nothing about *whose*
  // data they describe — reading them raw let a stale ready/error state from a
  // previous identity leak into a newly-switched-to one (render, autosync, and
  // visibility-sync could all act on it). dataReadyForCurrentIdentity/
  // dataLoadFailedForCurrentIdentity are the only versions any render gate or
  // effect should read; the raw booleans stay for setting, never for gating.
  const activeIdentityRef=useRef(null);
  const hydratedIdentityRef=useRef(null);
  // {uid,courts,packages} from a just-completed onboarding, waiting for that uid's first reconcile
  // (see applyPendingOnboarding). null otherwise.
  const pendingOnboardingRef=useRef(null);
  const dataReadyForCurrentIdentity=dataReady&&hydratedIdentityRef.current===user?.id;
  const dataLoadFailedForCurrentIdentity=dataLoadFailed&&hydratedIdentityRef.current===user?.id;

  // Verification finding: setStudents used to reassign a `let writePromise`
  // INSIDE setStudentsRaw's functional-update callback and read it right
  // after — reliable only when React happens to invoke that callback
  // synchronously (an internal optimization React applies only to the first
  // dispatch to this state since the last committed render, never
  // guaranteed). Every later dispatch in the same tick — e.g. resuming a
  // class with 2+ students — or even a single dispatch preceded by ANY prior
  // update to `students` in the component's lifetime (hydration always
  // counts) silently returned the initial Promise.resolve({status:
  // "skipped-no-identity"}) fallback instead of the real
  // enqueueCoachDataWrite promise, breaking onResume's "wait for students to
  // confirm before touching classes" atomicity gate in practice. Fix:
  // `enqueueCoachDataWrite` is now called directly in setStudents' own
  // synchronous body, never inside a React updater — `latestStudentsRef`
  // is this function's own synchronous "previous state" source of truth,
  // so multiple setStudents calls in the same tick (one per student) still
  // each see the other's result, exactly like a real functional update.
  const latestStudentsRef=useRef(students);
  useEffect(()=>{latestStudentsRef.current=students;},[students]); // defensive backstop only — every real writer below goes through applyStudentsLocally, which already keeps this in sync synchronously
  // Threaded into PagoModal/RecordatorioModal (via PaymentCard) so a cobro/recordatorio attempted
  // from an already-open modal re-checks the FRESHEST known state, synchronously, right before
  // acting — not just the `s` prop those modals were opened with, which stays frozen at whatever
  // it was when the card rendered. Catches the narrow window where a concurrent edit (another
  // device) marks the student inactive after the modal opened but before this client's own
  // students state has re-rendered to reflect it and unmount the modal on its own.
  const isStudentActiveNow=(studentId)=>isStudentActive(latestStudentsRef.current.find(x=>x.id===studentId));

  // Verification finding: `latestStudentsRef` was only being kept in sync by
  // the useEffect above, which runs one render AFTER a state change commits.
  // The wrapped `setStudents` updates it synchronously itself (see below),
  // but every RAW write — initial hydration, `reconcileCoachData`'s remote
  // apply, "Descartar" (resolveConflictDiscardMine/discardQuarantined), and
  // logout's reset — called `setStudentsRaw` directly, so a `setStudents`
  // call landing in the same tick as one of those (e.g. right after a coach
  // switch or a discard) could still resolve `prev` against the stale
  // pre-switch/pre-discard value. Single synchronous local-apply function,
  // used by EVERY writer of `students` (wrapped or raw) instead of adding a
  // timer or a second effect — closes that window at its source.
  const applyStudentsLocally=(next)=>{
    latestStudentsRef.current=next;
    setStudentsRaw(next);
  };

  // Section 6 (resume atomicity, classes side): the SAME fix as
  // latestStudentsRef/applyStudentsLocally, mirrored for `classes` — the
  // resume orchestrator needs setClasses' own returned promise to actually
  // reflect the real enqueueCoachDataWrite outcome (confirmed/conflict/
  // retrying/etc.), not just fire-and-forget, so it can decide whether
  // "classes" genuinely confirmed before ever reporting the resume as done.
  const latestClassesRef=useRef(classes);
  useEffect(()=>{latestClassesRef.current=classes;},[classes]); // defensive backstop only
  // "Anular pago" (Cobros) needs a synchronous read of the latest expenses at confirm time, the same
  // way latestStudentsRef/latestClassesRef serve their own guards. expenses has no wrapped-setter-level
  // sync today (setExpenses goes through React's own setExpensesRaw updater, not a direct v(prev) call
  // like setStudents/setClasses) — this stays an effect-only backstop, at most one render behind, which
  // the write-time guard's own re-resolve (against whatever IS in this ref) still protects correctly.
  const latestExpensesRef=useRef(expenses);
  useEffect(()=>{latestExpensesRef.current=expenses;},[expenses]);
  const applyClassesLocally=(next)=>{
    latestClassesRef.current=next;
    setClassesRaw(next);
  };

  // Verification finding: this used to mutate `c.dates=...` IN PLACE on a
  // combo object that could be the SAME reference already sitting in
  // latestStudentsRef.current/a previous render's state (whenever the caller
  // passed through an unrelated combo unchanged, e.g. `{...c,dates:newDates}`
  // reuses `c`'s other fields by reference, and a plain `.map` that returns
  // `c` itself for untouched students keeps the exact same object). Capping
  // one student's combo could silently corrupt what looked like an untouched
  // student elsewhere. Pure now: only ever returns new objects for an
  // (array,student,combo) actually capped; every unchanged reference is
  // returned as-is, so callers can rely on referential equality to detect
  // "nothing changed". Never mutates `next`, `latestStudentsRef.current`, or
  // any prior object — verified by the deep-freeze test in the offline suite
  // (freezing the input recursively and asserting applyGuard never throws in
  // strict mode, which it would if it ever attempted an in-place write).
  //
  // Verification finding: this ALSO used to close over the `classes` render
  // variable — a plain prop/state snapshot from whatever render created this
  // closure. A pause write landing in the SAME tick (via setClasses, which
  // updates latestClassesRef.current synchronously through
  // applyClassesLocally) would not be visible here until the NEXT render,
  // so applyGuard could compute pausedTerminals against a stale `classes`
  // and cap incorrectly. Reads latestClassesRef.current instead — always the
  // freshest committed-or-just-written classes snapshot, never a render
  // closure — exactly like setStudents/commitStudentsBatch already do for
  // latestStudentsRef.
  const applyGuard=(list)=>{
    if(!Array.isArray(list)) return list;
    const currentClasses=latestClassesRef.current;
    return list.map(s=>{
      if(!s.combos) return s;
      let changed=false;
      const combos2=s.combos.map(c=>{
        if(!(c.dates&&c.total&&c.dates.length>c.total)) return c;
        const myClasses=currentClasses.filter(cl=>cl.students&&cl.students.includes(s.id));
        const pausedTerminals=new Set();
        c.dates.forEach(d0=>{
          myClasses.forEach(cl=>{
            const {terminal,cancelInfo,broken}=resolveComboDateStatus(cl.dateCancellations,d0);
            if(broken||!terminal) return;
            if(cancelInfo&&cancelInfo.cancelType==="paused") pausedTerminals.add(terminal);
          });
        });
        const maxAllowed=c.total+pausedTerminals.size;
        if(c.dates.length<=maxAllowed) return c;
        console.warn("[GUARD] "+s.name+" combo dates "+c.dates.length+" > max "+maxAllowed+". Capping.");
        changed=true;
        return {...c,dates:c.dates.slice(0,maxAllowed)};
      });
      return changed?{...s,combos:combos2}:s;
    });
  };

  // Raw (non-persisting) setters, grouped for reconcileCoachData/conflict
  // resolution in coachData.js — they only ever apply data already confirmed
  // safe (remote reconcile, "keep mine"/"discard" conflict resolution),
  // never go through enqueueCoachDataWrite themselves. `setStudentsRaw`
  // here is `applyStudentsLocally`, not the bare useState setter — see its
  // own comment above; coachData.js only ever looks this up by the key name
  // "setStudentsRaw", so the key stays the same and nothing there changes.
  const rawSetters={setStudentsRaw:applyStudentsLocally,setClassesRaw:applyClassesLocally,setExpensesRaw,setCourtsRaw,setPackagesRaw,setFamiliesRaw};

  // Wrapped setters that persist to localStorage and enqueue a durable,
  // atomic compare-and-set write (coachData.js) — replaces the old
  // debounced direct-upsert syncToSupabase (Fase 2 rollout). Fire-and-forget
  // from here, same as before: the outbox/queue in coachData.js owns
  // retrying, conflict detection and crash recovery from this point on.
  // IMPORTANT: keep functional updates. Do not replace prev with closure state.
  // Multiple sequential updates depend on React's latest state.
  //
  // Verification finding (see latestStudentsRef's own comment above): resolve
  // `next` HERE, synchronously, against latestStudentsRef — never inside
  // setStudentsRaw's updater — so the returned promise is always the real
  // enqueueCoachDataWrite call, and a second setStudents in the same tick
  // (e.g. onResume updating a second student) still resolves `v(prev)`
  // against the first call's result, not a stale value.
  const setStudents=(v)=>{
    const prev=latestStudentsRef.current;
    const next=applyGuard(typeof v==="function"?v(prev):v);
    applyStudentsLocally(next);
    const writePromise=activeIdentityRef.current===user?.id?enqueueCoachDataWrite(user?.id,"students",next):Promise.resolve({status:"skipped-no-identity"});
    return writePromise;
  };
  // IMPORTANT: keep functional updates. Do not replace prev with closure state.
  // Multiple sequential updates depend on React's latest state.
  const setClasses=(v)=>{
    const prev=latestClassesRef.current;
    const next=typeof v==="function"?v(prev):v;
    applyClassesLocally(next);
    const writePromise=activeIdentityRef.current===user?.id?enqueueCoachDataWrite(user?.id,"classes",next):Promise.resolve({status:"skipped-no-identity"});
    return writePromise;
  };
  const setCourts=(v)=>{if(typeof v==="function"){setCourtsRaw(prev=>{const next=v(prev);if(activeIdentityRef.current===user?.id)enqueueCoachDataWrite(user?.id,"courts",next);return next;});}else{setCourtsRaw(v);if(activeIdentityRef.current===user?.id)enqueueCoachDataWrite(user?.id,"courts",v);}};
  const setPackages=(v)=>{if(typeof v==="function"){setPackagesRaw(prev=>{const next=v(prev);if(activeIdentityRef.current===user?.id)enqueueCoachDataWrite(user?.id,"packages",next);return next;});}else{setPackagesRaw(v);if(activeIdentityRef.current===user?.id)enqueueCoachDataWrite(user?.id,"packages",v);}};
  // IMPORTANT: keep functional updates. Do not replace prev with closure state.
  const setFamilies=(v)=>{if(typeof v==="function"){setFamiliesRaw(prev=>{const next=v(prev);if(activeIdentityRef.current===user?.id)enqueueCoachDataWrite(user?.id,"families",next);return next;});}else{setFamiliesRaw(v);if(activeIdentityRef.current===user?.id)enqueueCoachDataWrite(user?.id,"families",v);}};
  // E3: explicit, awaited write — replaces the old setCoachProfile, which
  // upserted to `coaches` as a fire-and-forget side effect of a generic
  // state setter (error only logged, never surfaced; local state and "saved"
  // UI updated before the write even resolved). Local state now only
  // changes after Supabase confirms the write.
  const saveCoachProfile=async(profile)=>{
    if(!user?.id) return {ok:false,error:new Error("saveCoachProfile: no authenticated user")};
    const {error}=await supabase.from("coaches").upsert({id:user.id,...profile});
    if(error){console.error("saveCoachProfile error:",error);return {ok:false,error};}
    setCoachProfileRaw(profile);
    return {ok:true};
  };
  const setExpenses=(v)=>{if(typeof v==="function"){setExpensesRaw(prev=>{const next=v(prev);if(activeIdentityRef.current===user?.id)enqueueCoachDataWrite(user?.id,"expenses",next);return next;});}else{setExpensesRaw(v);if(activeIdentityRef.current===user?.id)enqueueCoachDataWrite(user?.id,"expenses",v);}};

  // Coach profile (name/phone/email/sport/photo/currency) — a separate
  // table/RPC from the six outbox-backed keys, out of this Fase 2 rollout's
  // scope. Extracted as-is from the old combined loadData (same query, same
  // fields, same stale-identity guard, same non-fatal-on-error contract) so
  // it can run in parallel with reconcileCoachData instead of after it.
  const loadCoachProfile=async(userId)=>{
    try{
      const {data:profileData}=await supabase.from("coaches").select("*").eq("id",userId).single();
      if(activeIdentityRef.current!==userId) return;
      if(profileData){
        const profile={name:profileData.name||"Coach",sport:profileData.sport||"",photo:profileData.photo||null,phone:profileData.phone||"",email:profileData.email||"",currency:profileData.currency||""};
        setCoachProfileRaw(profile);
        // E3: previously only _cur.v (setCUR) was kept in sync here; `currency`
        // (the separate useState used as a remount key) was never updated by
        // loadData at all — it only got a real value once, at onboarding.
        if(profile.currency){setCUR(profile.currency);setCurrency(profile.currency);}
      }
    }catch(e){ console.error("Coach profile load error (non-fatal):",e); }
  };

  // Reload from Supabase when returning to the tab (multi-device sync) and
  // when a durable local write couldn't be confirmed while backgrounded.
  // Fase 2: this now calls exclusively reconcileCoachData (coachData.js) —
  // recoverOutbox + flushPending + fetchRemoteData + guarded apply, as one
  // single-flight unit — never a separately composed flush-then-load pair.
  // Coach profile is not re-fetched here (not part of the outbox/CAS path);
  // it only needs refreshing on identity mount, handled in the effect below.
  useEffect(()=>{
    // Same positive rule used throughout: only an onboarded, operational
    // coach reconciles coach_data. Account Access Control Phase C.1 —
    // isCoachOperational: a blocked/deactivated coach must not sync or
    // reload coach_data (decision 3), even though mode stays "coach" for them.
    const canReconcile=()=>user?.id&&isCoachOperational&&mode==="coach";
    const handleVisChange=()=>{
      if(document.visibilityState==="visible"&&canReconcile()){
        const myUserId=user.id;
        reconcileCoachData(myUserId,rawSetters,()=>activeIdentityRef.current===myUserId);
      }
    };
    // Section 14: coming back online triggers an immediate retry instead of
    // waiting for the scheduled backoff timer. reconcileCoachData's flushPending
    // is the single sanctioned way to (re)send the outbox — no separate retry path.
    const handleOnline=()=>{
      if(canReconcile()){
        const myUserId=user.id;
        reconcileCoachData(myUserId,rawSetters,()=>activeIdentityRef.current===myUserId);
      }
    };
    document.addEventListener("visibilitychange",handleVisChange);
    window.addEventListener("online",handleOnline);
    return ()=>{
      document.removeEventListener("visibilitychange",handleVisChange);
      window.removeEventListener("online",handleOnline);
    };
  },[mode,isCoachOperational,user?.id]);

  // Drops every piece of business state held for the previous identity — the six coach_data keys and
  // the coach profile — and forgets which identity dataReady/dataLoadFailed described. Used on EVERY
  // identity change (hydration effect below) and by handleLogout, so whatever way the identity changed
  // (logout, another tab, an expired/replaced session, the student portal), nothing of the previous
  // coach's data can stay on screen or be written back under the new one.
  const resetBusinessState=()=>{
    applyStudentsLocally([]);applyClassesLocally([]);setCourtsRaw([]);setPackagesRaw([]);setFamiliesRaw([]);
    setCoachProfileRaw({name:"Coach",sport:"",photo:null});setExpensesRaw([]);latestExpensesRef.current=[];
    setDataReady(false);
    setDataLoadFailed(false);
    hydratedIdentityRef.current=null;
    pendingOnboardingRef.current=null;
  };

  // Courts/packages chosen in OnboardingFlow (stashed by handleOnboardingComplete) are persisted here,
  // called only right after a successful reconcileCoachData for myUserId — so the identity is hydrated
  // (writes accepted by enqueueCoachDataWrite) and the reconcile's own remote apply is already queued
  // ahead of these functional updates: they append onto the reconciled value, never get replaced by it.
  // One-shot per onboarding; never applied to a different identity.
  const applyPendingOnboarding=(myUserId)=>{
    const pending=pendingOnboardingRef.current;
    if(!pending||pending.uid!==myUserId) return;
    pendingOnboardingRef.current=null;
    if(pending.courts.length) setCourts(prev=>[...prev,...pending.courts]);
    if(pending.packages.length) setPackages(prev=>[...prev,...pending.packages]);
  };

  // Student Portal hydration — the ONLY data path for mode==="student_portal": one call to
  // get_my_student_portal (never coach_data, never reconcileCoachData). Shared by the hydration effect
  // and retryLoadData. The payload must describe exactly the identity resolveSession resolved from this
  // user's own student_auth row (izi_student_id_raw / izi_student_coach_id); a mismatch, or "no such
  // student", fails closed to the existing "No pudimos cargar tu perfil" screen (students left empty).
  // Any other failure surfaces the retry screen — never a fallback read of coach_data.
  const loadStudentPortalData=async(myUserId)=>{
    const result=await loadMyStudentPortal();
    if(activeIdentityRef.current!==myUserId) return;
    if(result.ok){
      const mapped=mapStudentPortalPayload(result.data);
      const expectedStudentId=localStorage.getItem("izi_student_id_raw");
      const expectedCoachId=ls("izi_student_coach_id",null);
      const matches=mapped.studentId!=null&&String(mapped.studentId)===expectedStudentId
        &&mapped.coachId!=null&&String(mapped.coachId)===String(expectedCoachId);
      if(matches){
        applyStudentsLocally(mapped.students);
        applyClassesLocally(mapped.classes);
        setFamiliesRaw(mapped.families);
        // Read-only: the student's own payment movements (history) — raw setter, never an outbox write.
        setExpensesRaw(mapped.expenses);
        if(mapped.currency){setCUR(mapped.currency);setCurrency(mapped.currency);}
      } else {
        console.error("student portal: payload identity does not match this session's student_auth");
        applyStudentsLocally([]);applyClassesLocally([]);setFamiliesRaw([]);setExpensesRaw([]);
      }
      setDataLoadFailed(false);
      setDataReady(true);
    } else {
      const msg=String(result.error?.message||"");
      if(msg.includes("student_not_found")||msg.includes("no_student_link")){
        // No own record for this session: same fail-closed screen as before, no retry loop.
        applyStudentsLocally([]);applyClassesLocally([]);setFamiliesRaw([]);setExpensesRaw([]);
        setDataLoadFailed(false);
        setDataReady(true);
      } else {
        console.error("student portal load error:",result.error);
        setDataReady(false);
        setDataLoadFailed(true);
      }
    }
    hydratedIdentityRef.current=myUserId;
  };

  // Business-data hydration for a resolved identity (Fase D). resolveSession (now in
  // auth/, owned by AuthProvider) only resolves identity — it has no access to these
  // data-state closures, since AuthProvider is mounted above App in main.jsx. This
  // effect is what used to run inline inside resolveSession for the coach and
  // student_portal branches; moved here, same calls, same conditions, one render
  // tick later. dataReady/dataLoadFailed stay owned here, not in AuthProvider —
  // reused as-is, no new loading state introduced.
  useEffect(()=>{
    // First line, synchronous: this is the identity as of *this* invocation.
    // Any reconcileCoachData/loadCoachProfile/loadStudentPortalData call started
    // by a previous invocation checks this after its await — if it no longer
    // matches what it started with, that call is superseded and must not
    // call any setter.
    // E1/Fase 2: whoever was active a moment ago (if anyone, and if it
    // actually changed) may have in-memory retry timers/backoff state for
    // its outbox — cancel those before moving on, so they never fire under a
    // coachId that's no longer current. The durable outbox itself is never
    // touched here (coachData.js's cancelPendingSync contract) — a later
    // reconcile (this tab or another) must still be able to recover/flush it.
    const previousIdentity=activeIdentityRef.current;
    const nextIdentity=user?.id||null;
    if(previousIdentity!==nextIdentity){
      if(previousIdentity) cancelPendingSync(previousIdentity);
      // Identity changed (A→B, A→null, null→A): nothing held for the previous identity survives into
      // the next one, whichever way the change happened.
      resetBusinessState();
    }
    activeIdentityRef.current=nextIdentity;
    if(!user){
      setDataReady(false);
      setDataLoadFailed(false);
      return;
    }
    if(mode==="coach"){
      // Account Access Control Phase C.1 — a blocked/deactivated coach must
      // never have coach_data/coaches queried (decision 3). accountStatus is
      // resolved together with mode by resolveSession, so by the time this
      // effect runs for mode==="coach" it already reflects the real status —
      // no separate loading state needed here beyond skipping the query.
      if(!isCoachOperational) return;
      if(dataReadyForCurrentIdentity||dataLoadFailedForCurrentIdentity) return;
      const myUserId=user.id;
      (async()=>{
        // Fase 2: business-data hydration (the six outbox-backed keys) and
        // coach-profile hydration are independent concerns now — run them in
        // parallel. reconcileCoachData is single-flight and self-contained
        // (recoverOutbox + flushPending + fetchRemoteData + guarded apply);
        // App.jsx never composes those steps itself.
        const [businessResult]=await Promise.all([
          reconcileCoachData(myUserId,rawSetters,()=>activeIdentityRef.current===myUserId),
          loadCoachProfile(myUserId),
        ]);
        if(activeIdentityRef.current!==myUserId) return;
        if(businessResult.ok){
          // A real read of this coach's own data completed (rows, or confirmed
          // zero) — only now is it safe to let the setters' outbox writes run.
          setDataLoadFailed(false);
          setDataReady(true);
          applyPendingOnboarding(myUserId);
        } else {
          // reconcileCoachData couldn't get a real read — never treat that as
          // "empty account". dataReady stays false and dataLoadFailed surfaces
          // the retry screen instead of an empty dashboard.
          setDataReady(false);
          setDataLoadFailed(true);
        }
        // Whichever branch above ran, dataReady/dataLoadFailed now describe
        // myUserId's outcome — record that so a later identity can never read
        // this coach's ready/error state as its own.
        hydratedIdentityRef.current=myUserId;
      })();
    } else if(mode==="coach_new"){
      // Confirmed new coach: onboarding needs no business data. dataReady is NOT marked here — it means
      // "coach_data reconciled for this identity", and marking it would make the coach branch above skip
      // the reconcile once onboarding flips this same identity to mode="coach", leaving every write
      // refused (skipped-not-hydrated) for the whole session.
    } else if(mode==="student_portal"){
      // Account Access Control Phase C.1 — a blocked student must never have
      // student_auth/coach_data queried, and never reach the portal (decision
      // 8). izi_student_coach_id is only ever set by resolveSession on the
      // active-student path, so it's simply absent here anyway — this check
      // is the direct statement of the rule, not reliant on that absence.
      if(!isStudentOperational) return;
      if(dataReadyForCurrentIdentity||dataLoadFailedForCurrentIdentity) return;
      const myUserId=user.id;
      const coachId=ls("izi_student_coach_id",null);
      if(!coachId){setDataReady(true);hydratedIdentityRef.current=myUserId;return;}
      loadStudentPortalData(myUserId);
    }
  },[mode,user?.id,isCoachOperational,isStudentOperational]);

  // Single write for the whole signup+onboarding flow (Fase C). Nothing local
  // (coachProfile, courts, packages, currency, onboarded, mode) is touched
  // until Supabase confirms the upsert — on failure the wizard (OnboardingFlow)
  // stays mounted with all its local state intact (mode/onboarded didn't
  // change, so App keeps rendering the same OnboardingFlow instance) and shows
  // a minimal error/retry instead.
  const handleOnboardingComplete=async(data)=>{
    const profile={name:data.name||"Coach",sport:data.sport||"",photo:data.photo||null,currency:data.currency||"₲",country:data.country||""};
    if(!user){
      console.error("handleOnboardingComplete: no authenticated user, cannot save profile.");
      setOnboardingSaveFailed(true);
      return;
    }
    // Account Access Control Phase C.1 — capture the identity this
    // operation started for. resolvedUserIdRef is AuthProvider's own live
    // pointer to whichever identity is currently resolved (null after
    // logout, a different uid after a user switch) — every step below that
    // follows an await re-checks it against this snapshot, so a logout/user
    // switch mid-flight can never repopulate local state or report
    // success/failure that belongs to a session no longer on screen.
    //
    // Hallazgo v5 punto 4 — resolvedUserIdRef alone is not enough: nothing
    // clears it when AuthProvider's own effect actually tears down (it must
    // not — that's what keeps the Strict-Mode setup->cleanup->setup dedupe
    // working), so it can go on reading as "still this uid" even after a
    // real unmount, with no live provider left to safely act on behalf of.
    // originalLifecycleToken is AuthProvider's own already-hardened
    // mechanism for exactly this question (see resolveSession.js and
    // AuthProvider's reresolve()): null while torn down, and a NEW distinct
    // object on every fresh setup — including a Strict-Mode remount, which
    // this must NOT treat as a discontinuity on its own (the component
    // itself never unmounts in that case, only AuthProvider's effect
    // cycles) — captured once, here, and required to still match on every
    // later check.
    const originalUid=user.id;
    const originalLifecycleToken=lifecycleTokenRef?.current;
    const stillSameIdentity=()=>
      originalLifecycleToken!=null &&
      lifecycleTokenRef?.current===originalLifecycleToken &&
      resolvedUserIdRef.current===originalUid;

    let upsertError;
    try{
      const result=await supabase.from("coaches").upsert({id:originalUid,...profile,email:user.email,onboarded:true});
      upsertError=result.error;
    }catch(thrown){
      // A thrown exception (network-level, not a resolved {error}) must not
      // propagate as an unhandled rejection, and must not be reported against
      // whoever happens to be on screen NOW if that's no longer the identity
      // that started this — check first, exactly like the {error} path below.
      if(stillSameIdentity()){
        console.error("handleOnboardingComplete: coaches upsert threw:",thrown);
        setOnboardingSaveFailed(true);
      }
      return;
    }
    if(!stillSameIdentity()){
      // Logout or a user switch happened during the upsert — this outcome
      // no longer belongs to anyone currently on screen. Never surface an
      // error for the previous user, never touch local state.
      return;
    }
    if(upsertError){
      console.error("handleOnboardingComplete: coaches upsert failed, not marking onboarded:",upsertError);
      setOnboardingSaveFailed(true);
      return;
    }
    // Apply the local onboarding choices only once confirmed still current
    // (the check above). Profile/currency are applied now (they live in
    // `coaches`, already written above). Courts/packages are coach_data keys:
    // this identity is not hydrated yet (coach_new never reconciles), so a
    // setter here would only reach React state — its write is refused
    // (skipped-not-hydrated) and the first reconcile would replace it with
    // the remote value. They are handed to applyPendingOnboarding instead,
    // which persists them right after the reconcile that reresolve()'s
    // mode="coach" triggers in the hydration effect.
    pendingOnboardingRef.current={uid:originalUid,courts:data.courts||[],packages:data.packages||[]};
    setCUR(data.currency||"₲"); setCurrency(data.currency||"₲");
    setCoachProfileRaw(profile);

    // The coaches row now exists — reresolve() is the canonical source for
    // what that means. Never assign mode/onboarded/accountStatus manually:
    // get_my_account_status() will now see the row and (barring a real
    // restriction) return coach_status="active", which is what actually
    // flips isCoachOperational — assigning "coach"/onboarded=true directly
    // here would leave accountStatus.coach stuck null, silently blocking
    // every effect gated on isCoachOperational forever.
    let resolvedMode;
    try{
      resolvedMode=await reresolve();
    }catch(thrown){
      // reresolve() is hardened not to reject in the ordinary case (a
      // getSession() failure resolves to null, not a throw) — this catches
      // any genuinely unexpected exception so it becomes a controlled
      // failure instead of an unhandled rejection. Only reports the error
      // if still the same identity — a stale exception for a user who
      // already logged out must not surface anything.
      console.error("handleOnboardingComplete: reresolve() threw:",thrown);
      if(stillSameIdentity()) setOnboardingSaveFailed(true);
      return;
    }
    if(!stillSameIdentity()){
      // Logout or a user switch happened during reresolve() — its outcome,
      // whatever it was, belongs to a session that's no longer current.
      return;
    }
    if(resolvedMode!=="coach"||accountStatusRef?.current?.coach!=="active"){
      // resolveSession's "coach" mode is also returned for a
      // blocked/deactivated coach (mode alone never distinguishes them) —
      // accountStatusRef is checked precisely so a coach blocked/deactivated
      // in the instant between the upsert and this reresolve() doesn't get
      // waved through as operational. Either way: fail closed, stay on
      // OnboardingFlow (mode/onboarded were never touched by this function),
      // let the user retry.
      console.error("handleOnboardingComplete: reresolve() after onboarding did not confirm an active coach — mode:",resolvedMode,"accountStatus:",accountStatusRef?.current);
      setOnboardingSaveFailed(true);
      return;
    }
    setOnboardingSaveFailed(false);
    if(!data.skipToHome) setShowNewClass(true);
  };

  // Account Access Control Phase C.1 — wrapped in try/finally: the local
  // cleanup (izi_ keys, business-data arrays) must run whether authLogout()
  // resolves cleanly or not — it already guarantees its own internal
  // cleanup regardless of supabase.auth.signOut()'s outcome, but this local
  // cleanup must not additionally depend on authLogout() itself never
  // throwing. Used as the onSignOut handler from every AccountLockout
  // variant too (not authLogout directly) — signing out from a lockout/error
  // screen must clear the same local state as signing out from the
  // operational app.
  const handleLogout=async()=>{
    try{
      await authLogout();
    }finally{
      // Account Access Control Phase C.1 — isolated in its own try/catch: a
      // localStorage failure (quota, private-mode restrictions, anything)
      // must not skip the React state resets below — those are what
      // actually take the operational UI off screen, and must run
      // regardless of whether authLogout() OR this cleanup succeeds.
      // Verification finding (Prueba 11): this used to remove every
      // "izi_"-prefixed key, including "izi_outbox:*" — the durable
      // per-tab outbox coachData.js depends on surviving exactly this kind
      // of identity change (a coach logging out mid-send, or switching to
      // another coach in the same browser) so a later reconcile — this
      // coach logging back in, or another tab/coach — can recover it. Only
      // session keys (izi_mode, izi_onboarded, …) should go; the outbox must
      // not. BUG-ISO-01/02: per-coach Chat groups, not-yet-adopted legacy
      // groups and the six legacy business caches are preserved as well
      // (src/data/localCaches.js) — those caches are removed only by an
      // explicit, authorized clearLegacyBusinessCaches() call.
      clearLocalStateExceptOutbox();
      resetBusinessState();
    }
  };

  // Re-attempts reconcileCoachData/loadCoachProfile for the currently
  // authenticated coach after a failed read (see dataLoadFailed). Reuses
  // checkingProfile for the in-progress spinner — no new loading UI needed.
  const retryLoadData=async()=>{
    if(!user?.id) return;
    const myUserId=user.id;
    if(mode==="student_portal"){
      // Same single read path as the hydration effect — never reconcileCoachData for a student.
      if(!isStudentOperational) return;
      setCheckingProfile(true);
      await loadStudentPortalData(myUserId);
      setCheckingProfile(false);
      return;
    }
    setCheckingProfile(true);
    const [businessResult]=await Promise.all([
      reconcileCoachData(myUserId,rawSetters,()=>activeIdentityRef.current===myUserId),
      loadCoachProfile(myUserId),
    ]);
    if(activeIdentityRef.current===myUserId){
      if(businessResult.ok){setDataLoadFailed(false);setDataReady(true);applyPendingOnboarding(myUserId);}
      else{setDataReady(false);setDataLoadFailed(true);}
      hydratedIdentityRef.current=myUserId;
    }
    setCheckingProfile(false);
  };

  // Listen for navigation events from child components
  useEffect(()=>{
    const handler=(e)=>setTab(e.detail);
    document.addEventListener("izi-nav",handler);
    return ()=>document.removeEventListener("izi-nav",handler);
  },[]);

  const isFirstTime=students.length===0&&classes.length===0;

  const [notifications,setNotifications]=useState([
    {id:1,from:"coach",to:"all",text:"Mañana la clase empieza 15 min antes, a las 7:45. ⏰",time:"Ayer 18:30",type:"alert",read:false},
    {id:2,from:"coach",to:"all",text:"El miércoles se suspende la clase por mantenimiento de la cancha.",time:"Hoy 09:00",type:"alert",read:false},
  ]);

  const updateStudent=(u)=>setStudents(p=>p.map(s=>s.id===u.id?u:s));
  // Verification finding: passing the resume orchestrator's own `students`
  // PROP (a snapshot from whatever render created the closure) to build the
  // batch is itself a stale-closure risk — a payment, an attendance mark, or
  // a remote reconcile that lands AFTER that render but BEFORE this batch
  // actually commits would be silently overwritten, since the batch's `next`
  // was computed from the old snapshot, not from what's about to be
  // replaced. commitStudentsBatch now takes a PRODUCER function instead of a
  // precomputed array: it reads latestStudentsRef.current itself, calls the
  // producer with it SYNCHRONOUSLY (so the producer builds `next` — and any
  // metadata the caller needs back, like a resume operation — from the
  // actual state about to be committed, not a prop), applies the shared pure
  // applyGuard, commits via applyStudentsLocally (ref+state together,
  // synchronously — never inside a React updater), persists locally, and
  // issues exactly one enqueueCoachDataWrite call. A producer that finds
  // nothing to change returns null — no state mutation, no network call.
  const commitStudentsBatch=(producer)=>{
    const latest=latestStudentsRef.current;
    const outcome=producer(latest);
    if(!outcome) return {promise:Promise.resolve({status:"noop"})};
    const {next:rawNext,...meta}=outcome;
    const next=applyGuard(rawNext);
    applyStudentsLocally(next);
    const promise=activeIdentityRef.current===user?.id?enqueueCoachDataWrite(user?.id,"students",next):Promise.resolve({status:"skipped-no-identity"});
    return {promise,...meta};
  };

  // Verification finding: the plannedResume durable-detection effect reacts
  // to `classes` REACT STATE changing — which happens the instant the pause
  // write's local optimistic update commits (applyClassesLocally), NOT when
  // its underlying CAS write actually confirms server-side. Nothing else
  // forces a re-render when that confirmation lands later (enqueueCoachData-
  // Write's outbox bookkeeping is plain localStorage/module state, no
  // setState involved) — so the ONLY way to know a pause write is truly safe
  // to build a resume on top of is to ask the outbox directly. Read fresh
  // each call — never memoized/cached — so a write that confirms between two
  // scans is picked up correctly.
  const isClassesWriteSettled=()=>{
    if(!user?.id) return true; // no active identity — nothing pending to wait for
    const status=getSyncStatus(user.id).classes;
    return !(status.conflict||status.quarantined||status.volatileUnsafe||status.pendingOwn);
  };
  // Same check, generalized to any of the six CAS-tracked keys — "Anular pago" needs it for BOTH
  // students and expenses (its two independent writes) before it may even attempt either one.
  const isDataKeyWriteSettled=(key)=>{
    if(!user?.id) return true;
    const status=getSyncStatus(user.id)[key];
    return !(status.conflict||status.quarantined||status.volatileUnsafe||status.pendingOwn);
  };

  // "Anular pago" (Cobros → Historial de Pagos): undo ONE paid mensualidad and its linked income —
  // recoverable after a partial write, never stuck in a permanent "income-unresolved" dead end just
  // because the FIRST of the two writes already landed. Synchronous body, reads ONLY
  // latestStudentsRef/latestExpensesRef (never render-closure state or props), so a second confirm
  // fired before this call returns can't race it — by the time any later call runs, this call's own
  // setStudents/setExpenses have already updated the refs synchronously (applyStudentsLocally /
  // setExpensesRaw), so guardVoidMensualPayment's own re-resolve sees the up-to-date state and
  // performs (at most) exactly the write(s) still missing. The UI's busy-guard is defense in depth
  // on top of this, not the only thing preventing a double write.
  const handleVoidMensualPayment=({studentId,mensualidadId,mes,expectedPagoLinkId})=>{
    if(!isDataKeyWriteSettled("students")||!isDataKeyWriteSettled("expenses")) return {status:"void-unavailable",reason:"write-pending"};
    const student=latestStudentsRef.current.find(s=>s.id===studentId);
    const r=guardVoidMensualPayment({student,mensualidadId,mes,expenses:latestExpensesRef.current,expectedPagoLinkId});
    if(r.state==="blocked") return {status:"void-unavailable",reason:r.reason};
    if(r.state==="already-complete") return {status:"already-complete"};
    // A full void only while the payment is still operable (isMensualVoidWindowOpen); finishing a
    // half-done void (needs-*-update) is always allowed — leaving it half-done is never the safer option.
    if(r.state==="ready"&&!isMensualVoidWindowOpen({mes:r.mes,fechaPago:r.fechaPago})) return {status:"void-unavailable",reason:"void-window-closed"};
    // Not atomic: students and expenses are two independent outbox-backed keys — no cross-key
    // transaction exists anywhere in this app, so a crash or a failed write between these two calls
    // is a real possibility, not a theoretical one. Each write below only fires when the resolved
    // state says it's actually still needed — "ready" does both (expenses first, same rationale as
    // before: if the students write then fails, the mensualidad is left reading "Pagado" while its
    // income is already excluded from Finanzas, a silent under-count the coach can catch on
    // reconciliation, never a double-charge); "needs-student-update" only touches students (the
    // expense is already voided — re-voiding it would be a no-op but is skipped entirely, never
    // "re-confirmed"); "needs-expense-update" only touches expenses (the mensualidad is already
    // pendiente). Either way the NEXT call (retry or double-click) re-resolves fresh and finds
    // "already-complete" — zero further writes, never a second void.
    if(r.state==="ready"||r.state==="needs-expense-update"){
      setExpenses(p=>p.map(e=>e.id===r.expenseId?applyVoidExpense(e,TODAY_DATE):e));
    }
    if(r.state==="ready"||r.state==="needs-student-update"){
      const voidedIncome=latestExpensesRef.current.find(e=>e.id===r.expenseId);
      const anuladoEl=r.state==="needs-student-update"&&voidedIncome&&voidedIncome.voidedAt?voidedIncome.voidedAt:TODAY_DATE;
      setStudents(p=>p.map(s=>s.id!==studentId?s:{...s,combos:(s.combos||[]).map(c=>
        (c.packType==="mensual"&&(c.mensualidades||[]).some(m=>m.id===mensualidadId&&m.mes===mes))
          ?applyVoidMensualidadToCombo(c,mensualidadId,mes,anuladoEl):c
      )}));
    }
    return {status:"ok"};
  };

  // Mensual payment (Cobros → PagoModal): pays ONE period of the EXACT mensual combo the card showed
  // (payload.target, a mensualComboIdentity captured when the modal opened). Synchronous body that
  // reads ONLY latestStudentsRef/latestExpensesRef — never the modal's `s` prop — and re-runs
  // guardMensualPayment right before writing, so a stale modal, a concurrent edit, an already-paid
  // period or a second confirm (double click: the first call's setStudents has already updated
  // latestStudentsRef synchronously, so the period now reads as paid) all produce zero writes.
  // `dryRun` runs the same guard for PagoModal's review step without writing anything. On success:
  // exactly one students write and one addIncome, sharing one freshly minted pagoLinkId. Same
  // non-atomic students→expenses order the payment always had (see handleVoidMensualPayment).
  const handleRecordMensualPayment=(payload,{dryRun=false}={})=>{
    const {studentId,target,mes,fechaPago,monto,method}=payload||{};
    const student=latestStudentsRef.current.find(s=>s.id===studentId);
    if(!isStudentActive(student)) return {status:"blocked",reason:student?"inactive":"combo-unresolved"};
    const r=guardMensualPayment({student,target,mes,fechaPago,monto,expenses:latestExpensesRef.current});
    if(r.state==="blocked") return {status:"blocked",reason:r.reason,...(r.mes?{mes:r.mes}:{})};
    if(dryRun) return {status:"ok"};
    const pagoLinkId=crypto.randomUUID();
    // Paying the current or a future month with a different amount makes it the vigente price from
    // that month onward (same students write). Paying a PAST month never changes preciosMensuales —
    // that amount is history of that month only.
    const setsPrice=mes>=TODAY_DATE.slice(0,7)&&monto!==getMontoVigente(r.combo,mes);
    setStudents(p=>p.map(s=>s.id!==studentId?s:{...s,combos:(s.combos||[]).map(c=>{
      if(c!==r.combo) return c;
      const paid=applyMensualPaymentToCombo(c,{mes,fechaPago,monto,method,pagoLinkId});
      return setsPrice?applyPrecioMensual(paid,mes,monto):paid;
    })}));
    addIncome(monto,fechaPago,student.name,"Mensualidad "+mensualPeriodLabel(mes),{pagoLinkId,mes,method});
    return {status:"ok",pagoLinkId};
  };

  // "Guardar monto para [Mes]": the vigente price from `mes` onward, WITHOUT a payment — one
  // students write, no mensualidad row, no income. Same fresh-state re-validation as a payment.
  const handleSaveMensualAmount=({studentId,target,mes,monto}={})=>{
    const student=latestStudentsRef.current.find(s=>s.id===studentId);
    if(!isStudentActive(student)) return {status:"blocked",reason:student?"inactive":"combo-unresolved"};
    const r=guardMensualAmountSave({student,target,mes,monto});
    if(r.state==="blocked") return {status:"blocked",reason:r.reason};
    setStudents(p=>p.map(s=>s.id!==studentId?s:{...s,combos:(s.combos||[]).map(c=>c===r.combo?applyPrecioMensual(c,mes,monto):c)}));
    return {status:"ok"};
  };

  // Finanzas → editar un ingreso mensual vinculado (pagoLinkId): corrects the historical amount/date of
  // BOTH the income and its paid mensualidad, so Finanzas, Cobros and the export never disagree. Never
  // touches preciosMensuales. Refuses (zero writes) unless exactly one paid mensualidad carries the link.
  const handleEditLinkedMensualIncome=({expenseId,amount,date,category}={})=>{
    const exp=latestExpensesRef.current.find(e=>e.id===expenseId);
    if(!exp||!exp.pagoLinkId) return {status:"blocked",reason:"invalid"};
    if(exp.voided) return {status:"blocked",reason:"voided"};
    if(!Number.isInteger(amount)||amount<0||!isValidIsoDate(date)) return {status:"blocked",reason:"invalid"};
    const link=exp.pagoLinkId;
    const hits=[];
    latestStudentsRef.current.forEach(s=>(s.combos||[]).forEach(c=>{
      if(!isModernMensual(c)) return;
      (c.mensualidades||[]).forEach(m=>{
        if(m&&(m.pagoLinkId===link||(Array.isArray(m.historialPagos)&&m.historialPagos.some(e=>e&&e.pagoLinkId===link)))) hits.push({studentId:s.id,combo:c,row:m});
      });
    }));
    // Exactly one month carries this link, and it must be that month's ACTIVE payment — an income whose
    // link only survives as an older (anulado) event is never allowed to touch the active payment.
    if(hits.length!==1||hits[0].row.pagoLinkId!==link||!hits[0].row.fechaPago) return {status:"blocked",reason:"link-unresolved"};
    const {studentId,combo,row}=hits[0];
    const log=Array.isArray(row.historialPagos)?row.historialPagos:null;
    if(log&&log.filter(e=>e&&e.pagoLinkId===link).length>1) return {status:"blocked",reason:"link-unresolved"};
    const nextRow={...row,monto:amount,fechaPago:date,...(log?{historialPagos:log.map(e=>e&&e.pagoLinkId===link?{...e,monto:amount,fechaPago:date}:e)}:{})};
    setStudents(p=>p.map(s=>s.id!==studentId?s:{...s,combos:(s.combos||[]).map(c=>c!==combo?c:{...c,mensualidades:(c.mensualidades||[]).map(m=>m!==row?m:nextRow)})}));
    setExpenses(p=>p.map(e=>e.id!==expenseId?e:{...e,amount,date,category}));
    return {status:"ok"};
  };

  const sendNotification=(text,type="alert")=>{
    setNotifications(p=>[...p,{id:Date.now(),from:"coach",to:"all",text,time:"Ahora",type,read:false}]);
  };

  const handleLogin=(role)=>{
    setOnboardedP(false);
    setTab("dashboard");
    setShowNewClass(false);
    setShowNewStudent(false);
    setShowConfig(false);
    setShowInvite(false);
    setChatTarget(null);
    if(role==="coach_full"){
      setStudents(INIT_STUDENTS);
      setClasses(INIT_CLASSES);
      setCourts([
        {id:1,name:"Cancha A",address:"Av. España 1234",city:"Asunción"},
        {id:2,name:"Cancha B",address:"Calle Palma 567",city:"Asunción"},
        {id:3,name:"Cancha C",address:"Ruta 2 km 12",city:"San Lorenzo"},
      ]);
      setPackages([
        {id:1,name:"Clase individual",type:"individual",qty:null,price:80000},
        {id:2,name:"Combo 8 clases",type:"combo",qty:8,price:400000},
        {id:3,name:"Combo 12 clases",type:"combo",qty:12,price:550000},
        {id:4,name:"Plan Mensual",type:"mensual",qty:null,price:300000},
      ]);
      setExpenses(EXPENSES);
      setCUR("₲"); setCurrency("₲");
      setCoachProfileRaw({name:"Coach Carlos",sport:"Tenis",photo:null,currency:"₲"});
      setOnboardedP(true);
    } else {
      setStudents([]);
      setClasses([]);
      setCourts([]);
      setPackages([]);
      setExpenses([]);
      setCoachProfileRaw({name:"Coach",sport:"",photo:null});
    }
    setModeP(role);
  };



  // E3: no longer seeded from izi_profile — loadData now keeps this synced
  // via setCurrency (see loadData's coach-profile fetch) instead of relying
  // on a leftover localStorage snapshot.
  const [currency,setCurrency]=useState("₲");

  const updateCurrency=(cur)=>{
    setCurrency(cur);
  };

  // `meta` is optional and additive — every existing caller (unchanged) omits it and gets exactly the
  // same expense row as before. `meta.pagoLinkId`, when a caller supplies one, is the ONLY new field:
  // the explicit, unambiguous link stamped on both this income row and its mensualidad at payment time,
  // so "Anular pago" can find this exact row later without ever guessing from amount/date alone.
  const addIncome=(amount,date,studentName,detail,meta)=>{
    setExpenses(p=>[...p,{id:Date.now(),category:"Cobros clases",amount,type:"ingreso",date:date||TODAY_DATE,note:studentName,detail:detail||"",...(meta||{})}]);
  };

  // Eliminar clase (safe): ONE classes write. "all" deletes every date of the series, "future" every date from the
  // selected card's date on. Deleted dates leave the schedule; students, combos, payments, attendance and expenses are
  // never touched (src/schedule/classDeletion.js). Re-validated on the latest row inside the functional update.
  const handleDeleteClass=({seriesId,scope,fromDate})=>{
    if(isClassesWriteSettled&&!isClassesWriteSettled()) return {status:"refused",reason:"write-pending"};
    const at=new Date().toISOString();
    const op=(typeof crypto!=="undefined"&&crypto.randomUUID)?crypto.randomUUID():"del-"+Date.now();
    if(!latestClassesRef.current.some(c=>String(c.id)===String(seriesId))) return {status:"refused",reason:"not-found"};
    setClasses(p=>p.map(c=>{
      if(String(c.id)!==String(seriesId)) return c;
      const r=planClassDeletion({series:c,scope,fromDate,at,op});
      return r.status==="deleted"?r.series:c;
    }));
    return {status:"deleted"};
  };

  // --- Pure helper: calculate updated combo dates after occurrence change ---
  const calcUpdatedComboDates=(comboDates,total,newOcc)=>{
    const pastDates=comboDates.filter(d=>d<TODAY_DATE);
    const futureSlots=Math.max(0,total-pastDates.length);
    const newFutureDates=newOcc.filter(d=>d>=TODAY_DATE).slice(0,futureSlots);
    return [...pastDates,...newFutureDates].sort();
  };

  // --- Extracted from handleSaveClass (B: CreateNewClass) ---
  const createNewClass=(cd)=>{
    // Fail-fast pre-validation: every selected package must resolve to
    // something valid BEFORE any mutation (setClasses/setStudents/
    // addIncome) runs. A late guard inside setStudents's .map() caught this
    // too late — the class and the student's assignment to it had already
    // been created by then, and addIncome doesn't even look at
    // setStudents's result, so an invalid package could still get a real
    // income entry recorded.
    // NewClassModal (the only caller that builds cd.studentData) encodes a
    // combo selection as sd.pack=String(package.qty) — the real package id
    // lives in sd.packId, a separate field — so packages.find keyed on
    // sd.pack never matches here; validate the qty value sd.pack actually
    // carries instead of looking up a package by it.
    const invalidSd=(cd.studentData||[]).find(sd=>{
      if(sd.pack==="individual"||sd.pack==="mensual") return false;
      const n=parseInt(sd.pack);
      return !(Number.isInteger(n)&&n>0);
    });
    if(invalidSd){
      const invalidStudent=students.find(x=>x.id===invalidSd.id);
      alert("El paquete de "+(invalidStudent?.name||"un alumno")+" no tiene una cantidad de clases válida. Revisá el paquete en Configuración.");
      return false;
    }
    // Second fail-fast pre-validation, same rationale as above and same enforcement point — before
    // ANY of setClasses/setStudents/addIncome runs, never just relying on NewClassModal's own UI
    // gate (a direct or manipulated call to this handler must be refused exactly the same way).
    // Any selected combo/mensual student makes this a recurring class; days:[] or a set of
    // unrecognized names (both would otherwise let a date generator scan forever or invent
    // consecutive days) must never reach class/combo creation.
    const hasRecurringSd=(cd.studentData||[]).some(sd=>sd.pack!=="individual");
    if(hasRecurringSd&&!hasValidClassDays(cd.days)){
      alert(NO_VALID_CLASS_DAYS_MESSAGE);
      return false;
    }
    // Store a single class definition with occurrences array
    const dates=cd.occurrences&&cd.occurrences.length>0?cd.occurrences:[cd.date||TODAY_DATE];
    const newClass={
      ...cd,
      id:Date.now(),
      date:dates[0],
      occurrences:dates,
      attendanceLog:[],
      cancelledDates:[],
      rescheduledDates:[],
    };
    setClasses(p=>[...p,newClass]);
    // One stable id per mensual+paid student, generated ONCE before either loop below (combo creation,
    // then the income loop) so the mensualidad and its income row share exactly the same pagoLinkId —
    // never two independent crypto.randomUUID() calls that could silently produce an unlinked pair.
    // "Anular pago" (Cobros) is the only reader of this field.
    const mensualPagoLinkIds=new Map((cd.studentData||[]).filter(sd=>sd.pack==="mensual"&&sd.paid).map(sd=>[sd.id,crypto.randomUUID()]));
    if(cd.studentData&&cd.studentData.length>0){
      setStudents(p=>p.map(s=>{
        const sd=cd.studentData.find(x=>x.id===s.id);
        if(!sd) return s;
        const isIndividual=sd.pack==="individual";
        const isMensual=sd.pack==="mensual";
        // Combo qty comes straight from sd.pack (see the pre-validation
        // comment above for why — sd.pack IS the qty string for combos,
        // not a package id) and is already guaranteed to be a valid
        // positive integer by createNewClass's pre-validation above, which
        // runs before setClasses/setStudents/addIncome and bails out with
        // an alert if any selected package is invalid.
        // For individual: total = number of occurrences, dates = all occurrence dates
        const pn=isMensual?null:isIndividual?dates.length:parseInt(sd.pack);
        const packType=isMensual?"mensual":isIndividual?"individual":"combo";
        // For individual: use all occurrence dates directly
        const projectedClassDates=isIndividual?[...dates]:(()=>{
          const ds=[];
          if(!pn) return ds;
          // classDowSetFrom filters through normalizeValidClassDays — guaranteed real weekday
          // numbers or genuinely empty, never a Set{undefined} that would scan forever without
          // matching. No valid calendar here is a NewClassModal-level bug (it blocks saving a
          // combo student without valid days before this ever runs) reaching this defensively —
          // return no dates rather than inventing consecutive calendar days as a fallback.
          const dowSet=classDowSetFrom(cd.days);
          if(dowSet.size===0) return ds;
          let cur=new Date((cd.date||TODAY_DATE)+"T12:00:00");
          // Bounded like buildRenewalDates: with a real weekday, pn matches always land within
          // pn*7 days.
          for(let scanned=0;ds.length<pn&&scanned<=pn*7+7;scanned++){
            if(dowSet.has(cur.getDay())){
              ds.push(cur.getFullYear()+"-"+String(cur.getMonth()+1).padStart(2,"0")+"-"+String(cur.getDate()).padStart(2,"0"));
            }
            cur.setDate(cur.getDate()+1);
          }
          return ds;
        })();
        const amount=parseInt(sd.amount)||0;
        const paymentEntry=sd.paid&&amount>0?[{id:Date.now(),qty:pn||0,amount,method:"efectivo",date:cd.date||TODAY_DATE,dates:projectedClassDates}]:[];
        // Every createNewClass call is its own class, identified by sourceClassId —
        // two individual classes never merge, even with identical student/amount/paid/date.
        return {...s,combos:[...s.combos,{
          id:s.combos.length+1,
          total:pn,
          packType,
          sourceClassId:newClass.id,
          packId:sd.packId||sd.pack||"",
          used:0,
          paid:packType==="mensual"?undefined:sd.paid,
          paidCount:packType==="mensual"?undefined:(sd.paid?(pn||0):0),
          date:packType==="mensual"?(cd.date||TODAY_DATE):(cd.date||TODAY_DATE),
          payDate:packType==="mensual"?undefined:undefined,
          amount,
          // Mensual-specific fields
          ...(packType==="mensual"?{
            cobroDia:sd.cobroDia||parseInt((cd.date||TODAY_DATE).split("-")[2])||1,
            graciaDias:5,
            currency:"PYG",
            mensualidades:sd.paid?[{
              id:"M-"+(cd.date||TODAY_DATE).slice(0,7),
              mes:(cd.date||TODAY_DATE).slice(0,7),
              estado:"pagado",
              fechaVencimiento:(cd.date||TODAY_DATE),
              fechaPago:TODAY_DATE,
              monto:amount,
              method:sd.method||"Efectivo",
              pagoLinkId:mensualPagoLinkIds.get(sd.id)
            }]:[]
          }:{}),
          dates:projectedClassDates,
          payments:packType==="mensual"?[]:paymentEntry,
        }]};
      }));
      // Register income in Finanzas for paid students who chose to save payment
      cd.studentData.forEach(sd=>{
        const shouldSave=sd.savePay===undefined?true:sd.savePay;
        if(shouldSave&&sd.paid&&parseInt(sd.amount)>0){
          const pkg=packages.find(p=>String(p.id)===String(sd.pack));
          const studentName=students.find(s=>String(s.id)===String(sd.id))?.name||"Alumno";
          const detail=sd.pack==="mensual"||pkg?.type==="mensual"?"Plan Mensual":
            sd.pack==="individual"||pkg?.type==="individual"?"Clase Individual":
            pkg?.qty?(pkg.qty+" clases"):pkg?.name||"";
          addIncome(parseInt(sd.amount), cd.date||TODAY_DATE, studentName, detail, sd.pack==="mensual"?{pagoLinkId:mensualPagoLinkIds.get(sd.id)}:undefined);
        }
      });
    }
    return true;
  };

  // Advance absence notices (BUG-AGENDA-05 stage 2.1), saved from Asistencia on a future date: re-validated on the LATEST class row, one classes write, the class
  // row only (attendanceNotices); attendanceLog, students, combos and payments are never touched.
  const saveAbsenceNotices=({seriesId,date,changes})=>{
    if(isClassesWriteSettled&&!isClassesWriteSettled()) return {status:"refused",reason:"write-pending"};
    const row=latestClassesRef.current.find(c=>c.id===seriesId);
    const isMensual=sid=>{const st=latestStudentsRef.current.find(s=>s.id===sid);const combo=resolveStudentComboForClass(st,seriesId,date);return !!(combo&&combo.packType==="mensual");};
    const refused=noticeWriteRefusal({row,date,changes,todayDate:todayIso(),isMensual});
    if(refused) return {status:"refused",reason:refused};
    const at=new Date().toISOString();
    setClasses(p=>p.map(c=>c.id===seriesId?applyNoticesToClassRow(c,{date,changes,at}):c));
    return {status:"saved"};
  };

  const handleAttendance=(cls)=>{
    const wD=["Domingo","Lunes","Martes","Miércoles","Jueves","Viernes","Sábado"];
    const classDate=cls.date||new Date().toISOString().split("T")[0];
    // Stage 2.1: no definitive attendance for a future date (only advance notices); nothing is written.
    if(classDate>todayIso()) return {status:"future-attendance"};
    const day=wD[new Date(classDate+"T12:00:00").getDay()];
    const presentIds=cls.students||[];
    const ausenteDadaIds=cls.ausente_dada||[];
    const ausenteReprogIds=cls.ausente_reprog||[];
    // Resolve to the real class id (support expanded virtual classes)
    const realId=cls._seriesId||cls.id;
    const allClassStudents=classes.find(c=>c.id===realId)?.students||cls.students;
    // Merge the new entry once (replacing any prior entry for this date) — shared by the class log
    // write and the idempotent 'used' recount below, so both reflect the same final attendance state.
    const existingLogForClass=classes.find(c=>c.id===realId)?.attendanceLog||[];
    const mergedLog=[...existingLogForClass.filter(e=>e.date!==classDate),
      {date:classDate,day,present:presentIds,ausente_dada:ausenteDadaIds,ausente_reprog:ausenteReprogIds}];
    // Save attendance log with full status
    setClasses(p=>p.map(c=>c.id===realId?{...c,attendanceLog:mergedLog}:c));
    // Stage 1d: `used` is per student and combo, wherever a class of the combo was taken (slotMoves). The class
    // being saved is read with its merged log; without slotMoves nothing below differs from before.
    const classesForMoves=classes.map(c=>c.id===realId?{...c,attendanceLog:mergedLog}:c);
    setStudents(p=>p.map(s=>{
      // A student outside the roster whose combo moved a slot INTO this class and date (a recovery): only that combo.
      const guestIdx=allClassStudents.includes(s.id)?-1:comboIndexWithMoveInto(s.combos,realId,classDate);
      if(guestIdx>=0){
        const combos=[...s.combos];
        const target=combos[guestIdx];
        const series=classesForMoves.find(c=>c.id===target.sourceClassId);
        const newUsed=countUsedForCombo({combo:target,studentId:s.id,dc:series?.dateCancellations||{},attendanceLog:series?.attendanceLog||[],baseClassId:target.sourceClassId,classes:classesForMoves})
          +dueDadaNoticeCount({combo:target,studentId:s.id,classes:classesForMoves});
        combos[guestIdx]={...target,used:newUsed};
        return {...s,combos};
      }
      if(!allClassStudents.includes(s.id)) return s;
      const combos=[...s.combos];
      if(combos.length===0) return s;
      // Target the combo for this attendance save, in layers: (1) sourceClassId
      // match — a class with known identity can never bump 'used' on another
      // class's combo; (2) legacy date heuristic (contains classDate, supports
      // legacy single c.date) — search from the end so the most recent
      // matching combo wins if more than one unexpectedly matches; (3) fall
      // back to the last combo when none contains it, preserving prior
      // behavior for that case.
      let targetIdx=-1;
      for(let i=combos.length-1;i>=0;i--){
        if(combos[i].sourceClassId===realId){targetIdx=i;break;}
      }
      if(targetIdx===-1){
        for(let i=combos.length-1;i>=0;i--){
          const c=combos[i];
          if((c.dates||[]).includes(classDate)||c.date===classDate){targetIdx=i;break;}
        }
      }
      const lastIdx=targetIdx>=0?targetIdx:combos.length-1;
      const target=combos[lastIdx];
      // Recompute 'used' idempotently from the merged attendance log (present+ausente_dada = given),
      // instead of incrementing blindly — re-saving or changing status for the same date no longer drifts.
      // BUG-COMBO-01: each slot is read where it really happened (the terminal of its reschedule chain in
      // THIS series), so a class reprogrammed and given elsewhere counts; explicit attendance only.
      const targetDates=target.dates||(target.date?[target.date]:[]);
      const seriesDc=(target.sourceClassId===realId||target.sourceClassId===undefined)?(classes.find(c=>c.id===realId)?.dateCancellations||{}):{};
      // Same inputs as before (countAttendedSlots when the combo has no slotMoves); moved slots count at their destination.
      // Stage 2.1: plus slots consumed only by a due Ausente – Dada notice (0 without notices).
      const newUsed=countUsedForCombo({combo:{...target,dates:targetDates},studentId:s.id,dc:seriesDc,attendanceLog:mergedLog,baseClassId:target.sourceClassId!==undefined?target.sourceClassId:realId,classes:classesForMoves})
        +dueDadaNoticeCount({combo:{...target,dates:targetDates},studentId:s.id,classes:classesForMoves});
      combos[lastIdx]={...target,used:newUsed};
      return {...s,combos};
    }));
    // For ausente_reprog: mark their combo date as needing reschedule
    // (coach will reschedule from Agenda)
  };

  // ---- Release a reprogrammed, already-given ORIGINAL date and renew from it (Agenda and Cobros share it) ----
  // Durable order, each step confirmed before the next: (1) students — the slot keeps its position in combo.dates
  // and takes its real date, plus slotRelocations; from then on that combo never reads the old entry, so nothing
  // counts twice; (2) the class — the entry leaves dateCancellations only while it still says exactly that
  // reprogramming, the destination joins occurrences, releasedReschedules keeps the entry; (3) the renewal from
  // the released date. Every step is re-validated against the LATEST state (refs). A partial result is finished by
  // the next attempt or by the recovery effect below; nothing is ever guessed or picked instead.
  const releaseInFlightRef=useRef(new Set());
  const writeConfirmed=(o)=>!!o&&(o.status==="confirmed"||o.status==="already_applied");
  const releaseAndRenew=async({seriesId,date,onlyStudentIds})=>{
    const key=seriesId+"|"+date;
    if(releaseInFlightRef.current.has(key)) return {status:"blocked",reason:"write-pending"};
    if(!isClassesWriteSettled()) return {status:"blocked",reason:"write-pending"};
    releaseInFlightRef.current.add(key);
    try{
      const today=todayIso();
      const cand=resolveReleaseCandidate({classes:latestClassesRef.current,students:latestStudentsRef.current,seriesId,date,todayDate:today});
      if(!cand.ok) return {status:"blocked",reason:cand.reason,blockDate:cand.blockDate};
      // The release is a series fact (all affected students); the renewal can be limited to one student (Cobros).
      const studentIds=onlyStudentIds?cand.studentIds.filter(id=>onlyStudentIds.includes(id)):cand.studentIds;
      if(cand.kind==="releasable"){
        const opId=crypto.randomUUID();
        const at=new Date().toISOString();
        let refused=null;
        const {promise}=commitStudentsBatch(latest=>{
          const plan=planRelease({classes:latestClassesRef.current,students:latest,seriesId,date,todayDate:today,opId,at});
          if(!plan.ok){refused=plan;return null;}
          return {next:plan.nextStudents};
        });
        const studentsResult=await promise;
        if(refused) return {status:"blocked",reason:refused.reason,blockDate:refused.blockDate};
        if(!writeConfirmed(studentsResult)) return {status:"blocked",reason:"write-failed",key:"students"};
      }
      // Class part (also the recovery of a half-done release).
      const state=releaseStateOf({series:latestClassesRef.current.find(c=>c.id===seriesId),students:latestStudentsRef.current,date});
      if(state.state==="class-pending"){
        const classesResult=await setClasses(p=>p.map(c=>c.id===seriesId?applyReleaseToClassRow(c,state.record):c));
        if(!writeConfirmed(classesResult)) return {status:"blocked",reason:"write-failed",key:"classes"};
      } else if(state.state!=="released") return {status:"blocked",reason:"inconsistent"};
      // Renewal, from the latest committed state.
      let renewRefused=null;
      const {promise:renewPromise}=commitStudentsBatch(latest=>{
        let next=latest,changed=false;
        for(const sid of studentIds){
          const r=buildRenewalAfterRelease({classes:latestClassesRef.current,students:next,studentId:sid,seriesId,date,todayDate:today});
          if(!r.ok){if(r.reason!=="already-renewed") renewRefused=r;continue;}
          next=next.map(st=>st.id===sid?{...st,combos:[...(st.combos||[]),r.combo]}:st);
          changed=true;
        }
        return changed?{next}:null;
      });
      const renewResult=await renewPromise;
      if(renewRefused) return {status:"blocked",reason:renewRefused.reason,blockDate:renewRefused.blockDate};
      if(renewResult.status!=="noop"&&!writeConfirmed(renewResult)) return {status:"blocked",reason:"write-failed",key:"students"};
      return {status:"completed",studentIds};
    } finally {
      releaseInFlightRef.current.delete(key);
    }
  };
  // Cobros: the release candidate of one student, read from the LATEST state (null when none).
  const findReleaseRenewalFor=(studentId)=>{
    const cand=findReleaseCandidateForStudent({classes:latestClassesRef.current,students:latestStudentsRef.current,studentId,todayDate:todayIso()});
    return cand&&cand.ok?cand:null;
  };
  const releaseRenewal={find:findReleaseRenewalFor,run:releaseAndRenew};
  // "Separar clases fusionadas" (Detalles de Pagos). One class write, applied only if the LATEST state still yields the
  // exact before/after the coach confirmed in the preview; the row keeps the audit record (chainRepairs). Idempotent.
  const repairFusedChains=async({seriesId,expectedBefore,expectedAfter})=>{
    const key="fused|"+seriesId;
    if(releaseInFlightRef.current.has(key)||!isClassesWriteSettled()) return {status:"blocked",reason:"write-pending"};
    releaseInFlightRef.current.add(key);
    try{
      const plan=planFusedRepairChecked({classes:latestClassesRef.current,students:latestStudentsRef.current,seriesId,todayDate:todayIso()});
      if(!plan.ok) return {status:"blocked",reason:plan.reason==="none"?"changed":plan.reason,blockDate:plan.blockDate};
      if(JSON.stringify(plan.before)!==JSON.stringify(expectedBefore)||JSON.stringify(plan.after)!==JSON.stringify(expectedAfter)) return {status:"blocked",reason:"changed"};
      const opId=crypto.randomUUID();
      const at=new Date().toISOString();
      let applied=false;
      const result=await setClasses(p=>p.map(c=>{
        if(c.id!==seriesId) return c;
        const n=applyFusedRepairToClassRow(c,plan,{opId,at});
        applied=n!==c;
        return n;
      }));
      if(!applied) return {status:"blocked",reason:"changed"};
      if(!writeConfirmed(result)) return {status:"blocked",reason:"write-failed"};
      return {status:"completed",sharedStep:plan.sharedStep};
    } finally {
      releaseInFlightRef.current.delete(key);
    }
  };
  const fusedRepair={
    find:(studentId)=>findFusedRepairForStudent({classes:latestClassesRef.current,students:latestStudentsRef.current,studentId,todayDate:todayIso()}),
    run:repairFusedChains,
  };
  // "Agregar día al combo" (Agenda). Durable order: (1) ONE students write for every affected student (re-planned on
  // the latest state inside the producer; refused unless it still yields the exact confirmed preview), (2) the class:
  // the date joins occurrences and class.addedDates keeps the record. A missing class part is finished by the next
  // attempt or by the recovery effect below; nothing is ever applied to only part of the students.
  const addComboDay=async({seriesId,date,expected})=>{
    const key="add|"+seriesId+"|"+date;
    if(releaseInFlightRef.current.has(key)||!isClassesWriteSettled()) return {status:"blocked",reason:"write-pending"};
    releaseInFlightRef.current.add(key);
    try{
      const today=todayIso();
      const opId=crypto.randomUUID();
      const at=new Date().toISOString();
      let refused=null,studentIds=[];
      const {promise}=commitStudentsBatch(latest=>{
        const plan=planComboDayAddition({classes:latestClassesRef.current,students:latest,seriesId,date,todayDate:today});
        if(!plan.ok){refused=plan;return null;}
        if(plan.signature!==expected){refused={reason:"changed"};return null;}
        studentIds=plan.affected.map(a=>a.studentId);
        return {next:applyAdditionToStudents(latest,plan,{opId,at})};
      });
      const studentsResult=await promise;
      if(refused) return {status:"blocked",reason:refused.reason,blockDate:refused.blockDate};
      if(!writeConfirmed(studentsResult)) return {status:"blocked",reason:"write-failed",key:"students"};
      const classesResult=await setClasses(p=>p.map(c=>c.id===seriesId?applyAdditionToClassRow(c,{opId,date,studentIds,at}):c));
      if(!writeConfirmed(classesResult)) return {status:"blocked",reason:"write-failed",key:"classes"};
      return {status:"completed",studentIds};
    } finally {
      releaseInFlightRef.current.delete(key);
    }
  };
  // Recovery: a release whose students part is saved but whose class part is not (reload, lost connection) is
  // completed here, idempotently, only once the classes queue is settled. Never touches a date that changed.
  // The effect calls the CURRENT render's function through a ref, so it always reads the latest setters/state.
  const completePendingReleasesRef=useRef(()=>{});
  completePendingReleasesRef.current=()=>{
    if(!user?.id||!dataReadyForCurrentIdentity) return;
    if(!isClassesWriteSettled()) return;
    for(const pending of findPendingReleaseCompletions(latestClassesRef.current,latestStudentsRef.current)){
      const key=pending.seriesId+"|"+pending.date;
      if(releaseInFlightRef.current.has(key)) continue;
      releaseInFlightRef.current.add(key);
      Promise.resolve(setClasses(p=>p.map(c=>c.id===pending.seriesId?applyReleaseToClassRow(c,pending):c)))
        .finally(()=>releaseInFlightRef.current.delete(key));
    }
    for(const pending of findPendingAdditionCompletions(latestClassesRef.current,latestStudentsRef.current)){
      const key="add|"+pending.seriesId+"|"+pending.date;
      if(releaseInFlightRef.current.has(key)) continue;
      releaseInFlightRef.current.add(key);
      Promise.resolve(setClasses(p=>p.map(c=>c.id===pending.seriesId?applyAdditionToClassRow(c,pending):c)))
        .finally(()=>releaseInFlightRef.current.delete(key));
    }
  };
  useEffect(()=>{ completePendingReleasesRef.current(); },[classes,students,user?.id,dataReadyForCurrentIdentity]);

  const [pendingReprog,setPendingReprog]=useState(null);
  const handleRefresh=async()=>{if(user?.id)await reconcileCoachData(user.id,rawSetters,()=>activeIdentityRef.current===user.id);};

  const handleNavigate=(section,params)=>{
    setTab(section);
    if(params?.subTab&&section==="cobros") setFinanceTab(params.subTab);
    if(params?.subTab&&typeof params.subTab==="string") setFinanceTab(params.subTab);
    if(params?.reprog) setPendingReprog(params.reprog);
  };

  // --- Extracted from handleSaveClass (A3: CleanRemovedStudents) ---
  const removeStudentsFromClass=(cd,realId)=>{
    if(cd.students){
      const originalClass=classes.find(c=>c.id===realId);
      const removedStudentIds=(originalClass?.students||[]).filter(id=>!(cd.students||[]).includes(id));
      if(removedStudentIds.length>0){
        const classDates=new Set(originalClass?.occurrences||[originalClass?.date].filter(Boolean));
        // Stage 0 (BUG-AGENDA-05): handleSaveClass refuses the edit before any write when a removed student has a
        // history (studentRemovalBlock judges exactly the combos cleanCombosAfterClassRemoval touches), so this only
        // ever cleans students added by mistake.
        setStudents(p=>p.map(s=>{
          if(!removedStudentIds.includes(s.id)) return s;
          return {...s,combos:cleanCombosAfterClassRemoval(s.combos,realId,classDates)};
        }));
      }
    }
  };

  // --- Extracted from handleSaveClass (A4: StudentPacks) ---
  const updateStudentPacks=(cd)=>{
    if(cd.studentPacks){
      try {
      const realId=cd._seriesId||cd.id;
      const editedClass=classes.find(c=>c.id===realId)||cd;
      // Fail-fast, before setStudents/addIncome runs — never just a per-student no-op deep
      // inside the map below. Adding a combo OR mensual (non-individual) student's package to
      // this class only makes sense if the class itself has a configured weekly calendar.
      // Business rule: mensual billing uses cobroDia, but the CLASS a mensual student is enrolled
      // in still meets weekly, on cls.days — Agenda/Asistencia generation for that class depends on
      // it exactly like a combo class does, so a mensual assignment needs a valid calendar just as
      // much. Only a genuine individual (single-date, no weekly recurrence) selection is exempt.
      // Guards a direct/manipulated call to this handler exactly like createNewClass's own
      // pre-validation does, independent of whatever EditClassScreen's UI already checked.
      const hasRecurringSp=Object.values(cd.studentPacks).some(sp=>{
        if(!sp||!sp.pack) return false;
        const pkg=packages.find(pk=>String(pk.id)===String(sp.pack));
        const isIndividual=sp.pack==="individual"||pkg?.type==="individual";
        return !isIndividual;
      });
      if(hasRecurringSp&&!hasValidClassDays(editedClass.days)){
        alert(NO_VALID_CLASS_DAYS_MESSAGE);
        return;
      }
      // Populated (at most once per student) by the map below, then read AFTER setStudents returns —
      // never call addIncome from inside a state updater. This app's setStudents wrapper invokes its
      // updater function synchronously, exactly once (never React's own double-invoke), so this array
      // is filled exactly once too: one queued income per newly-paid mensual student, never duplicated.
      const mensualIncomesToRecord=[];
      setStudents(p=>p.map(s=>{
        const sp=cd.studentPacks[s.id]||cd.studentPacks[String(s.id)];
        if(!sp||!sp.pack) return s;
        const pkg=packages.find(pk=>String(pk.id)===String(sp.pack));
        const isMensual=sp.pack==="mensual"||pkg?.type==="mensual";
        const isIndividual=sp.pack==="individual"||pkg?.type==="individual";
        const qty=isMensual?null:isIndividual?1:pkg?.qty||(!isNaN(parseInt(sp.pack))&&parseInt(sp.pack)<100?parseInt(sp.pack):null)||8;
        const packType=isMensual?"mensual":isIndividual?"individual":"combo";
        const combos=[...s.combos];
        // Select the combo this edit should act on, in three layers — never
        // silently touch another class's combo:
        //  1) sourceClassId===realId (search newest-first — a class could
        //     have more than one combo over its lifetime, e.g. after a
        //     structural change).
        //  2) Legacy date heuristic (combo.dates/combo.date matches this
        //     class's date) — ONLY among combos with no sourceClassId at
        //     all; a combo that already has an explicit sourceClassId
        //     pointing elsewhere is never reconsidered here just because a
        //     date happens to coincide.
        //  3) Legacy fallback: last combo in the array — identical to the
        //     behavior before this fix.
        // Matching via layer 2/3 never writes sourceClassId onto that combo
        // — none of the write sites below set it, so a legacy combo found
        // this way stays exactly as legacy as it was.
        let targetIdx=-1;
        for(let i=combos.length-1;i>=0;i--){
          if(combos[i].sourceClassId===realId){targetIdx=i;break;}
        }
        if(targetIdx===-1){
          const relevantDate=cd.date||editedClass?.date;
          if(relevantDate){
            for(let i=combos.length-1;i>=0;i--){
              const c=combos[i];
              if(c.sourceClassId!==undefined) continue;
              if((c.dates||[]).includes(relevantDate)||c.date===relevantDate){targetIdx=i;break;}
            }
          }
        }
        if(targetIdx===-1) targetIdx=combos.length-1;
        const lastCombo=targetIdx>=0?combos[targetIdx]:null;
        const lastDate=lastCombo?.dates?.slice(-1)[0]||"";
        const today=new Date().toISOString().slice(0,10);
        // Stage 2.1: `used` read with due Ausente – Dada notices (= lastCombo.used without them).
        const lastUsed=lastCombo?effectiveComboUsed({combo:lastCombo,studentId:s.id,classes}):0;
        // Safe class deletion: a combo whose class was deleted with nothing of it left to happen is over — a student who
        // comes back starts a new combo from scratch (its classes in favour are never reused).
        const endedByDeletion=!!(lastCombo&&lastCombo.packType!=="mensual"&&classes.some(c=>Object.values(c.dateCancellations||{}).some(isDeletedEntry))
          &&comboEndedByDeletion({cards:expandClasses(classes),combo:lastCombo,studentId:s.id}));
        const lastComboFullyUsed=endedByDeletion||!lastDate||((lastDate<today)&&lastUsed>=(lastCombo?.total||0));
        const hasActiveCombo=!endedByDeletion&&lastCombo&&(
          (lastDate&&lastDate>=today) ||
          (lastCombo.packType==="mensual") ||
          (lastUsed<(lastCombo.total||0))
        );
        // Existing mensual combo (modern or legacy) reached via Editar Clase: package and paid are
        // effectively read-only from this screen (Cobros/PagoModal own those — see
        // EditClassScreen's isExistingMensual gate) and structural changes are out of scope for
        // mensual regardless (see the block below). The ONLY field this screen may change for an
        // already-active mensual combo is cobroDia, applied in isolation — every other field is
        // preserved byte-for-byte via the spread, including mensualidades[]/fechaPago/pagoLinkId/
        // amount/payments[]/sourceClassId. A legacy combo (no mensualidades[] yet) can gain or
        // change a cobroDia here without being promoted to modern — isModernMensual only ever
        // looks at mensualidades[], never at cobroDia's presence. No package/pack fallthrough
        // reaches this combo afterward: this branch always returns before the logic below runs.
        if(hasActiveCombo&&lastCombo&&lastCombo.packType==="mensual"){
          const requestedCobroDia=sp.cobroDia;
          const validCobroDia=Number.isInteger(requestedCobroDia)&&requestedCobroDia>=1&&requestedCobroDia<=31?requestedCobroDia:undefined;
          if(validCobroDia!==undefined&&validCobroDia!==lastCombo.cobroDia){
            combos[targetIdx]={...lastCombo,cobroDia:validCobroDia};
            return {...s,combos};
          }
          return s;
        }
        // Explicit structural-change detection (BUG 2 fix) — replaces relying on
        // sameStructure (below) as an implicit proxy for "package unchanged". Before
        // this, any real structural change (individual<->combo, combo qty A->B) that
        // wasn't the narrow sameStructure case fell through to the date-sync branch
        // with the OLD combo's total, silently discarding the newly selected
        // package's qty/type — e.g. Individual->Combo 8 kept total:1.
        if(hasActiveCombo&&lastCombo){
          const oldPackType=lastCombo.packType||"combo";
          const structureChanged=packType!==oldPackType||(packType==="combo"&&qty!==lastCombo.total);
          if(structureChanged&&(oldPackType==="mensual"||packType==="mensual")){
            // Mensual<->combo/individual is out of scope for this fix — mensual carries
            // its own fields (cobroDia, mensualidades, currency) that this branch does
            // not build, so falling through would either silently drop the mensual
            // structure or silently drop the combo/individual selection. Block instead
            // of corrupting either shape.
            alert("El cambio entre paquete mensual y combo/individual todavía no puede hacerse desde la edición de clase.");
            return s;
          }
          if(structureChanged){
            let newTotal;
            if(packType==="individual"){
              newTotal=1;
            } else if(pkg&&Number.isInteger(pkg.qty)&&pkg.qty>0){
              newTotal=pkg.qty;
            } else if(!pkg){
              // Legacy fallback: EditClassScreen offers a bare "8 clases" option
              // (sp.pack="8", no real package behind it) when packages.length===0.
              // Accept sp.pack as a literal qty ONLY when there's no pkg at all —
              // never as a general parseInt(sp.pack) fallback that could swallow
              // an unmatched real package id.
              const bareQty=Number(sp.pack);
              if(Number.isInteger(bareQty)&&bareQty>0&&bareQty<100){
                newTotal=bareQty;
              } else {
                alert("El paquete de "+s.name+" no tiene una cantidad de clases válida. Revisá el paquete en Configuración.");
                return s;
              }
            } else {
              alert("El paquete de "+s.name+" no tiene una cantidad de clases válida. Revisá el paquete en Configuración.");
              return s;
            }
            // Never truncate history: a downgrade (or individual with more than 1
            // class already given/paid) must be rejected outright, not silently
            // clamped — clamping would misrepresent classes the student already
            // received or paid for.
            const consumed=lastUsed;
            const existingPaidCount=Number(lastCombo.paidCount||0);
            if(newTotal<consumed||newTotal<existingPaidCount){
              alert("No se puede cambiar el paquete de "+s.name+": ya hay "+Math.max(consumed,existingPaidCount)+" clases dadas o pagadas, más que el nuevo total ("+newTotal+"). Elegí un paquete con más clases.");
              return s;
            }
            const pastDates=(lastCombo.dates||[]).filter(d=>d<TODAY_DATE);
            const futureSlots=Math.max(0,newTotal-pastDates.length);
            const newFutureDates=(cd.occurrences||[]).filter(d=>d>=TODAY_DATE).slice(0,futureSlots);
            const newDates=[...pastDates,...newFutureDates].sort();
            // payments/paidCount/paid/used are intentionally carried over untouched —
            // a structural change never invents or truncates payment history, and
            // used is re-derived from attendance elsewhere (handleAttendance), which
            // stays valid as long as the historical dates remain in combo.dates.
            combos[targetIdx]={
              ...lastCombo,
              packType,
              packId:String(sp.pack),
              amount:parseInt(sp.amount)||lastCombo.amount||0,
              total:newTotal,
              dates:newDates,
            };
            return {...s,combos};
          }
        }
        // Same-structure re-template/re-price: identical packType="combo" and qty as the
        // active combo, just a different catalog template/price. Correct packId/amount on
        // the existing combo in place — no new combo, no dates/used/paid touched here.
        // Structural changes (qty differs, or individual/mensual) are out of scope and fall
        // through to the existing behavior below, unchanged.
        const sameStructure=hasActiveCombo&&pkg&&pkg.type==="combo"&&(lastCombo.packType||"combo")==="combo"&&qty===lastCombo.total;
        let workingCombo=sameStructure?{...lastCombo,packId:String(pkg.id),amount:pkg.price}:lastCombo;
        // Never for mensual: a modern mensual combo's real payment status lives in mensualidades[]
        // (PagoModal/getMensualEstado), not in this legacy paid/paidCount/payments shape — writing it
        // here would corrupt the combo (paidCount:0 despite paid:true, since mensual's total is null)
        // without ever touching the real ledger. Marking a mensual student paid from this screen is
        // out of scope; use Cobros, which finds and updates the same combo (see the mensual branch below).
        if(hasActiveCombo&&sp.paid===true&&workingCombo&&workingCombo.packType!=="mensual"&&!workingCombo.paid){
          const paymentRecord={
            id:Date.now(),
            qty:workingCombo.total||0,
            amount:workingCombo.amount||sp.amount||0,
            method:"efectivo",
            date:TODAY_DATE,
            dates:workingCombo.dates||[],
          };
          workingCombo={...workingCombo,paid:true,paidCount:workingCombo.total||0,payments:[...(workingCombo.payments||[]),paymentRecord]};
          combos[targetIdx]=workingCombo;
          return {...s,combos};
        }
        if(hasActiveCombo){
          if(cd.occurrences&&workingCombo.dates&&!cd._occOnly){
            const newDates=calcUpdatedComboDates(workingCombo.dates,workingCombo.total||workingCombo.dates.length,cd.occurrences);
            combos[targetIdx]={...workingCombo,dates:newDates};
            return {...s,combos};
          }
          if(sameStructure){
            combos[targetIdx]=workingCombo;
            return {...s,combos};
          }
          return s;
        }
        if(!lastDate||lastComboFullyUsed){
          const startDate=cd.date||today;
          if(isMensual){
            // Same canonical shape createNewClass builds for a mensual student — cobroDia + mensualidades
            // — never the legacy paid/paidCount/payments shape below. PagoModal's own "find the mensual
            // combo" lookup (packType==="mensual"&&combo.cobroDia) will match THIS combo later and update
            // it in place, so a payment made afterward through Cobros never creates a second one.
            const amount=parseInt(sp.amount)||0;
            const cobroDia=sp.cobroDia||parseInt(startDate.split("-")[2])||1;
            const payMonth=startDate.slice(0,7);
            // Same id stamped on the mensualidad AND queued for the one addIncome call below — the
            // explicit link "Anular pago" resolves by, never guessed from amount/date alone.
            const pagoLinkId=sp.paid===true?crypto.randomUUID():null;
            if(sp.paid===true&&amount>0) mensualIncomesToRecord.push({studentId:s.id,studentName:s.name,amount,date:startDate,payMonth,pagoLinkId});
            combos.push({
              id:combos.length+1,
              total:null,
              packType:"mensual",
              sourceClassId:realId,
              packId:String(sp.pack||""),
              used:0,
              date:startDate,
              amount,
              cobroDia,
              graciaDias:5,
              currency:"PYG",
              mensualidades:sp.paid===true?[{id:"M-"+payMonth,mes:payMonth,estado:"pagado",fechaVencimiento:startDate,fechaPago:today,monto:amount,method:sp.method||"Efectivo",pagoLinkId}]:[],
              payments:[],
            });
          } else {
            const editedClassFull=classes.find(c=>c.id===realId);
            const realOcc=(editedClassFull?.occurrences||[]).filter(d=>d>=startDate);
            const total=qty||8;
            const newDates=realOcc.slice(0,total);
            if(newDates.length===0){
              // classDowSetFrom filters through normalizeValidClassDays — guaranteed real weekday
              // numbers or genuinely empty, never a Set{undefined} that would scan forever without
              // ever matching. No valid calendar: never fall back to "match every day" (that WAS
              // this loop's `dowSet.size===0` behavior) — leave newDates empty rather than
              // inventing a calendar the class was never actually configured with.
              const dowSet=classDowSetFrom(editedClass.days||[]);
              if(dowSet.size>0){
                let cur=new Date(startDate+"T12:00:00");
                // Bounded like buildRenewalDates: with a real weekday, `total` matches always land
                // within total*7 days.
                for(let scanned=0;newDates.length<total&&scanned<=total*7+7;scanned++){
                  if(dowSet.has(cur.getDay())){
                    newDates.push(cur.getFullYear()+"-"+String(cur.getMonth()+1).padStart(2,"0")+"-"+String(cur.getDate()).padStart(2,"0"));
                  }
                  cur.setDate(cur.getDate()+1);
                }
              }
            }
            combos.push({
              id:combos.length+1,
              total:qty,
              packType,
              sourceClassId:realId,
              used:0,
              paid:sp.paid===true,
              paidCount:sp.paid===true?(qty||0):0,
              date:newDates[0]||startDate,
              amount:parseInt(sp.amount)||0,
              dates:newDates,
              payments:sp.paid===true?[{id:Date.now(),qty:qty||0,amount:parseInt(sp.amount)||0,method:"efectivo",date:today,dates:newDates}]:[],
            });
          }
        } else {
          if(targetIdx>=0){
            combos[targetIdx]={...combos[targetIdx],total:qty,amount:parseInt(sp.amount)||combos[targetIdx].amount};
          }
        }
        return {...s,combos};
      }));
      // Exactly one addIncome per newly-paid mensual student, AFTER setStudents (its updater already
      // ran synchronously above) — never inside the updater itself, so a re-render or a future change
      // to setStudents's own implementation can never turn this into a duplicate income.
      mensualIncomesToRecord.forEach(({studentName,amount,date,payMonth,pagoLinkId})=>{
        addIncome(amount,date,studentName,"Mensualidad "+mesLabel(payMonth),{pagoLinkId});
      });
      } catch(err){ console.error("studentPacks error:", err); }
    }
  };

  // --- Extracted from handleSaveClass (A2: ApplyToAll) ---
  const applyEditToClass=(cd,realId,singleDateOverride)=>{
    if(cd._occOnly){
      setClasses(p=>p.map(c=>c.id!==realId?c:{...c,occurrences:cd.occurrences||c.occurrences}));
      return;
    }
    // BUG-AGENDA-05: regenerated occurrences never drop a date with a history (past, attendance, dateCancellations
    // entry, added date) — read from the real row, not from the edited card.
    const occurrencesKeepingHistory=(c)=>cd.occurrences?keepDatesWithHistory({previous:c.occurrences||[],next:cd.occurrences,attendanceLog:c.attendanceLog,dateCancellations:c.dateCancellations,addedDates:c.addedDates,todayDate:todayIso()}):c.occurrences;
    if(cd._singleDate){
      // "Solo esta clase": the series fields were already checked unchanged in handleSaveClass; none of the card's
      // fields (date, cancelled, _virtualId…) are merged into the series row. Only the occurrences may change.
      // Stage 2.2: plus this date's own time/court when it changed (one write, class row only).
      setClasses(p=>p.map(c=>{
        if(c.id!==realId) return c;
        const next={...c,occurrences:occurrencesKeepingHistory(c)};
        return singleDateOverride?applyOverrideToClassRow(next,singleDateOverride):next;
      }));
      return;
    }
    if(cd.applyToAll){
      setClasses(p=>p.map(c=>{
        if(c.id===realId){
          // attendanceLog's only owner is handleAttendance — cd.attendanceLog here
          // is a per-date snapshot copied from the virtual xClasses instance being
          // edited (expandClasses sets it to just that one date's log entry, or
          // none), never the class's real full history. Force it back to the
          // real value so a plain field edit can never truncate attendance.
          // Stage 0: no card id, card state (paused, cancelled…) or scope flag is ever merged into the series row.
          return {...c,...seriesFieldsFromEdit(cd),id:realId,date:c.date,occurrences:occurrencesKeepingHistory(c),attendanceLog:c.attendanceLog};
        }
        return c;
      }));
    } else {
      setClasses(p=>p.map(c=>c.id===realId?{...c,...cd,id:realId,attendanceLog:c.attendanceLog}:c));
    }
  };

  // ╔══════════════════════════════════════════════════════════════════════╗
  // ║                    handleSaveClass — ARCHITECTURE                   ║
  // ╠══════════════════════════════════════════════════════════════════════╣
  // ║                                                                     ║
  // ║  DATA OWNERSHIP (each datum has a single owner):                    ║
  // ║                                                                     ║
  // ║  class              → config (title, days, time, court, students)   ║
  // ║  class.occurrences  → calendar dates                                ║
  // ║  class.dateCancellations → per-date states (paused/cancelled)       ║
  // ║  class.attendanceLog → attendance (modified by handleAttendance)    ║
  // ║  student.combo      → package/balance (modified by PagoModal,      ║
  // ║                        createNewClass, doResume)                    ║
  // ║  student.combo.dates → package dates (modified by createNewClass,   ║
  // ║                        doResume, updateStudentPacks)                ║
  // ║  Grey boxes         → CALCULATED by isNextComboPending              ║
  // ║  Stepper            → CALCULATED by buildAllDates                   ║
  // ║                                                                     ║
  // ║  RULE: handleSaveClass when EDITING only touches class.             ║
  // ║  student.combo is NEVER modified during edit.                       ║
  // ║                                                                     ║
  // ╠══════════════════════════════════════════════════════════════════════╣
  // ║                                                                     ║
  // ║  INTERCEPTOR FLAGS (control which branch executes):                 ║
  // ║                                                                     ║
  // ║  cd.cancelled===true   → CANCEL: marks date in dateCancellations   ║
  // ║  cd.cancelType==="paused" → PAUSE: marks dates as paused           ║
  // ║  cd._resuming          → RESUME: un-pauses dates >= editDate       ║
  // ║  cd._reactivating      → REACTIVATE: deletes dateCancellation      ║
  // ║  cd._occOnly           → only update occurrences, skip everything  ║
  // ║  cd._pauseResumeDate   → legacy pre-calc auto-resume path; no       ║
  // ║                           current UI caller sets it (kept for      ║
  // ║                           documented interceptor compat, not dead- ║
  // ║                           code-removed this session — do not       ║
  // ║                           confuse with _plannedResumeDate below)   ║
  // ║  cd._plannedResumeDate → "pausar con fecha": records a DURABLE      ║
  // ║                           plannedResume on the class row itself     ║
  // ║                           (survives F5) — the mount/reconcile       ║
  // ║                           detection effect in Agenda completes it   ║
  // ║                           via the shared runResumeOperation, not    ║
  // ║                           via this pre-calc path                    ║
  // ║                                                                     ║
  // ║  IMPORTANT: If none of these flags are set, the interceptor is      ║
  // ║  SKIPPED and the edit flows to applyEditToClass → updateStudentPacks║
  // ║                                                                     ║
  // ╠══════════════════════════════════════════════════════════════════════╣
  // ║                                                                     ║
  // ║  EXTRACTED FUNCTIONS:                                               ║
  // ║                                                                     ║
  // ║  applyEditToClass(cd, realId)   → updates class props               ║
  // ║  removeStudentsFromClass(cd, realId) → cleans combos for removed    ║
  // ║  updateStudentPacks(cd)         → creates/updates student packages  ║
  // ║  createNewClass(cd)             → full class creation flow          ║
  // ║  calcUpdatedComboDates(...)     → pure helper for date calculation  ║
  // ║                                                                     ║
  // ║  handleSaveClass FLOW:                                              ║
  // ║  if(isEdit)                                                         ║
  // ║    ├── interceptor (pause/cancel/resume/reactivate) → return        ║
  // ║    ├── applyEditToClass(cd, realId)                                 ║
  // ║    ├── removeStudentsFromClass(cd, realId)                          ║
  // ║    ├── updateStudentPacks(cd)                                       ║
  // ║    └── return                                                       ║
  // ║  createNewClass(cd)                                                 ║
  // ║                                                                     ║
  // ╠══════════════════════════════════════════════════════════════════════╣
  // ║                                                                     ║
  // ║  STATE WRAPPER RULE:                                                ║
  // ║  setClasses/setStudents use React functional updaters (prev=>...)   ║
  // ║  to ensure sequential updates always read the latest state.         ║
  // ║  DO NOT replace prev with closure state — multiple sequential       ║
  // ║  updates depend on React's latest state.                            ║
  // ║                                                                     ║
  // ╚══════════════════════════════════════════════════════════════════════╝

  const handleSaveClass=(cd,isEdit=false)=>{
    if(isEdit&&cd._revertReprog){
      // "Volver a fecha original": its own branch — never the generic interceptor below (no card fields are merged
      // into the series row). Re-validated HERE against the LATEST classes/students (refs, same synchronous tick as
      // the write) and a fresh "today"; a pending/conflicted classes write blocks it. Removes only dateCancellations[origin].
      const realId=cd._seriesId||cd.id;
      const {origin,dest}=cd._revertReprog;
      if(isClassesWriteSettled&&!isClassesWriteSettled()) return {status:"revert-unavailable",reason:"write-pending"};
      const blocked=guardRevertReprogWrite({series:latestClassesRef.current.find(c2=>c2.id===realId),students:latestStudentsRef.current,originDate:origin,expectedDest:dest,todayDate:todayIso()});
      if(blocked) return blocked;
      return setClasses(p=>p.map(c=>c.id===realId?applyRevertReprogToClassRow(c,origin):c));
    }
    if(isEdit){
      // Resolve virtual id to real series id
      const realId=cd._seriesId||cd.id;
      const editDate=cd.date; // the specific date being edited

      // "Solo esta clase" (BUG-AGENDA-05): refused when it changes a series field, checked against the LATEST row;
      // nothing is written. It never goes through the per-date branch below (the edited card may be paused or
      // cancelled): only the package changes and the occurrences are saved.
      // Stage 2.2: time and court change for THIS date only (class.occurrenceOverrides), re-validated on the latest row
      // (live date, valid times, start before end). Applied directly, as the owner decided (2026-11-21): no extra
      // confirmation, also on a date with recorded attendance — time/court never touch attendance, students or combos.
      let singleDateOverride=null;
      if(cd._singleDate){
        const latestRow=latestClassesRef.current.find(c2=>c2.id===realId);
        const changes=singleDateRefusedChanges(latestRow,cd,latestStudentsRef.current.map(s=>s.id));
        if(changes.length>0) return {status:"single-date-edit-refused",changes};
        const values=latestRow?overrideValuesFrom(latestRow,cd):null;
        if(values&&overrideChanges(latestRow,editDate,values)){
          const why=overrideRefusal({row:latestRow,date:editDate,values,confirmedAttendance:true});
          if(why) return {status:"override-refused",reason:why};
          singleDateOverride={date:editDate,values,at:new Date().toISOString()};
        }
      }

      // Handle per-date cancellation/pause for recurring classes. An edit (EditClassScreen sends no card state, and
      // "A Todas las Clases" / "Solo esta clase" are edits) never runs Pausar or Cancelar here.
      if(!cd._singleDate&&!cd.applyToAll&&(cd.cancelled===true||cd.cancelType==="paused"||cd._resuming||cd._reactivating)&&editDate){
        // A dated reprogramming may never land on a date that already carries another class or reprogramming of this
        // series (that fuses two classes into one — BUG-AGENDA-03). Checked against the LATEST state; nothing is written.
        // "Mover al final del paquete" keeps its own write-time guard (guardEndOfPackageWrite) and is not re-judged here.
        if(cd.cancelled===true&&cd.cancelType==="cancelled_reprog"&&cd.rescheduledTo&&!cd._endOfPackage){
          const conflict=rescheduleDestinationConflict({series:latestClassesRef.current.find(c2=>c2.id===realId),students:latestStudentsRef.current,fromDate:editDate,destination:cd.rescheduledTo,knownSeriesIds:new Set(latestClassesRef.current.map(c2=>c2.id))});
          if(conflict) return {status:"reprog-destination-conflict",reason:conflict};
        }
        // "Mover al final del paquete": the destination the user confirmed is re-validated here against the
        // LATEST classes/students (refs, same synchronous tick as the write below). If it is no longer the
        // free target, nothing is written and no other date is picked.
        if(cd._endOfPackage){
          const blocked=guardEndOfPackageWrite({series:latestClassesRef.current.find(c2=>c2.id===realId),students:latestStudentsRef.current,slotDate:editDate,expectedDate:cd._endOfPackage,todayDate:TODAY_DATE,knownSeriesIds:new Set(latestClassesRef.current.map(c2=>c2.id))});
          if(blocked) return blocked;
        }
        // Pre-calculate replacement dates BEFORE any state updates
        let _replacements=[];
        if(cd.cancelType==="paused"&&cd._pauseResumeDate){
          const rDatePre=cd._pauseResumeDate;
          const clsPre=classes.find(c2=>c2.id===realId);
          if(clsPre){
            const allCDPre=new Set();
            (clsPre.students||[]).forEach(sid=>{const st=students.find(s=>s.id===sid);if(st)(st.combos||[]).forEach(combo=>{(combo.dates||[]).forEach(d=>allCDPre.add(d));});});
            const pausedPre=(clsPre.occurrences||[]).filter(d=>d>=editDate&&d<rDatePre&&allCDPre.has(d));
            const lastCDArr=[...allCDPre].sort();
            const lcdPre=lastCDArr[lastCDArr.length-1]||"";
            const startPre=lcdPre&&lcdPre>=rDatePre?lcdPre:rDatePre;
            // classDowSetFrom filters through normalizeValidClassDays — guaranteed real weekday
            // numbers or genuinely empty, never a Set{undefined} that would scan forever without
            // ever matching (this loop was previously unbounded — the exact infinite-loop risk
            // this session's fix targets). No valid calendar: never fall back to "match every
            // day" — leave _replacements empty rather than inventing dates this class's own
            // configuration never actually supports.
            const dowPre=classDowSetFrom(clsPre.days||[]);
            if(dowPre.size>0){
              let curPre=new Date(startPre+"T12:00:00");
              if(lcdPre&&lcdPre>=rDatePre) curPre.setDate(curPre.getDate()+1);
              // Bounded like buildRenewalDates: with a real weekday, pausedPre.length matches
              // always land within pausedPre.length*7 days.
              for(let scanned=0;_replacements.length<pausedPre.length&&scanned<=pausedPre.length*7+7;scanned++){
                if(dowPre.has(curPre.getDay())){
                  _replacements.push(curPre.getFullYear()+"-"+String(curPre.getMonth()+1).padStart(2,"0")+"-"+String(curPre.getDate()).padStart(2,"0"));
                }
                curPre.setDate(curPre.getDate()+1);
              }
            }
          }
        }

        const classesWritePromise=setClasses(p=>p.map(c=>{
          if(c.id!==realId) return c;
          const dc={...(c.dateCancellations||{})};
          let occ=c.occurrences?[...c.occurrences]:[];
          // plannedResume: durable record of a "pausar con fecha" intention,
          // living on the CLASS row itself (not in transient React state) so
          // it survives F5/logout/login — see the mount/reconcile detection
          // effect in Agenda. Optional field, absent on old data; every
          // return below threads it through unchanged unless this exact
          // action creates or completes one.
          let plannedResume=c.plannedResume;

          if(cd.cancelType==="paused"){
            dc[editDate]={cancelType:"paused",rescheduledTo:null};
            // Verification finding: combo.dates holds each student's ORIGINAL
            // contracted dates and is never updated by a reprogramación (that
            // only ever touches dateCancellations). A date reprogrammed
            // forward (possibly through a chain, X→Y→Z) still sits in
            // combo.dates at its original position — matching future
            // c.occurrences against the raw combo.dates values silently
            // stops finding anything once every contracted date has either
            // elapsed or been reprogrammed past today. Resolve each
            // contracted date to its effective (post-reschedule) terminal
            // first — combo.dates itself is read-only here, never modified.
            const allComboDates=new Set();
            (c.students||[]).forEach(sid=>{const st=students.find(s=>s.id===sid);if(st)(st.combos||[]).forEach(combo=>{
              resolveEffectiveComboDates(combo.dates,c.dateCancellations).forEach(d=>allComboDates.add(d));
            });});
            const rDate=cd._pauseResumeDate;
            (c.occurrences||[]).forEach(d=>{
              const shouldPause=rDate?(d>=editDate&&d<rDate):(d>=editDate);
              if(shouldPause&&allComboDates.has(d)) dc[d]={cancelType:"paused",rescheduledTo:null};
            });
            if(_replacements.length>0) occ=[...new Set([...occ,..._replacements])].sort();
            // Safe class deletion: a replacement date of an already deleted series is deleted too (never reappears).
            if(_replacements.length>0) Object.assign(dc,markAddedDatesDeleted(c,dc,_replacements));
            // Section 4: "pausar con fecha" now records its intent durably,
            // in this SAME write, instead of only in a transient pendingResume
            // React state that a reload could lose before it ever ran. One
            // planned resume per class at a time — a new one (a fresh pause
            // action with a date) replaces whatever was there, since the
            // prior one, if any, must have already been about a pause this
            // new action is superseding.
            if(cd._plannedResumeDate){
              plannedResume={id:crypto.randomUUID(),classId:realId,resumeDate:cd._plannedResumeDate,requestedAt:Date.now(),completed:false};
            }
          } else if(cd._resuming){
            return applyResumeToClassRow({c,cd,realId,editDate,dc,occ,plannedResume});
          } else if(cd.cancelled){
            dc[editDate]={cancelType:cd.cancelType||"cancelled",rescheduledTo:cd.rescheduledTo||null};
          } else {
            delete dc[editDate];
          }
          // Stage 2.2: Reprogramar at another time -> that time (and the series duration) for the destination date only.
          const destValues=cd.cancelled===true&&cd.cancelType==="cancelled_reprog"&&cd.rescheduledTo&&cd._destTime?reprogDestinationValues(c,cd._destTime):null;
          const withDest=row=>destValues?applyOverrideToClassRow(row,{date:cd.rescheduledTo,values:destValues,at:new Date().toISOString()}):row;
          if(!c.occurrences||c.occurrences.length===0){
            const {_plannedResumeDate:_prdate2,_destTime:_dt2,...cdClean}=cd;
            return withDest({...c,...withoutCardOverride(cdClean,cd),id:realId,dateCancellations:dc,plannedResume});
          }
          const {cancelled:_c,cancelType:_ct,rescheduledTo:_rt,date:_d,_virtualId:_v,_seriesId:_s,_isRescheduledInstance:_ri,attendanceLog:_al,applyToAll:_aa,paused:_p,_resuming:_re,_pauseResumeDate:_prd,_reactivating:_ra,_plannedResumeDate:_prdate3,_endOfPackage:_eop,_destTime:_dt3,...rest}=cd;
          // Stage 2.2: a card's own per-date time/court never reaches the series row.
          return withDest({...c,...withoutCardOverride(rest,cd),id:realId,dateCancellations:dc,occurrences:occ,plannedResume});
        }));

        // Update student combo dates with pre-calculated replacement dates
        if(_replacements.length>0){
          const clsForSids=classes.find(c2=>c2.id===realId);
          const sids=clsForSids?.students||cd.students||[];
          setStudents(prev=>prev.map(s=>{
            if(!sids.includes(s.id)) return s;
            const combos2=[...(s.combos||[])];
            let lastIdx=-1;
            for(let ci=combos2.length-1;ci>=0;ci--){if(combos2[ci].dates&&combos2[ci].packType!=="mensual"){lastIdx=ci;break;}}
            if(lastIdx===-1) return s;
            const combined=[...new Set([...combos2[lastIdx].dates,..._replacements])].sort();
            combos2[lastIdx]={...combos2[lastIdx],dates:combined};
            return {...s,combos:combos2};
          }));
        }
        return classesWritePromise;
      }

      // Fail-fast, before ANY state write in this edit (applyEditToClass writes classes;
      // updateStudentPacks writes students and can queue addIncome) — checked once here against
      // the incoming form data itself, so a direct/manipulated cd can never save classes first
      // and fail on students after, nor record income before the invalid calendar is discovered.
      const hasRecurringSpEdit=cd.studentPacks&&Object.values(cd.studentPacks).some(sp=>{
        if(!sp||!sp.pack) return false;
        const pkg=packages.find(pk=>String(pk.id)===String(sp.pack));
        const isIndividual=sp.pack==="individual"||pkg?.type==="individual";
        return !isIndividual;
      });
      if(hasRecurringSpEdit&&!hasValidClassDays(cd.days)){
        alert(NO_VALID_CLASS_DAYS_MESSAGE);
        return;
      }
      // Stage 0 (BUG-AGENDA-05), against the LATEST state, before any write: a student with a history is never
      // removed (no combo with payments/attendance is cut or deleted), and an edit never leaves future combo or
      // individual dates without an Agenda card. Nothing is written when refused.
      {
        const latestSeries=latestClassesRef.current.find(c2=>c2.id===realId);
        const blocked=studentRemovalBlock({series:latestSeries,students:latestStudentsRef.current,nextStudentIds:cd.students});
        if(blocked.length>0) return {status:"student-removal-blocked",blocked};
        const affected=comboDatesLeftWithoutCard({series:latestSeries,students:latestStudentsRef.current,nextOccurrences:cd.occurrences,todayDate:todayIso()});
        if(affected.length>0) return {status:"weekday-change-blocked",affected};
      }
      applyEditToClass(cd, realId, singleDateOverride);
      removeStudentsFromClass(cd, realId);
      updateStudentPacks(cd);
      return;
    }
    return createNewClass(cd);
  };

  const coachTabs=[
    {id:"dashboard",label:"Inicio"},{id:"students",label:"Alumnos"},
    {id:"agenda",label:"Agenda"},{id:"chat",label:"Chat"},
    {id:"cobros",label:"Cobros"},{id:"finanzas",label:"Finanzas"},
  ];

  // checkingProfile only covers identity resolution now (Fase D) — loadData for
  // "coach" and the student data fetch for "student_portal" run afterward, in the
  // effect above. Without this extra clause there'd be a render tick between
  // identity resolving and dataReady flipping where the dashboard/student portal
  // would flash with stale/empty state. Uses the identity-scoped versions, not
  // raw dataReady/dataLoadFailed — during an A→B switch the raw booleans can
  // still read as A's for one or more renders, which would let this fall through
  // to A's dashboard/retry screen under B's identity. dataLoadFailedForCurrentIdentity
  // is excluded from the loading condition so a real (current-identity) load
  // failure falls through to its own retry screen below instead of spinning forever.
  const awaitingBusinessData=(mode==="coach"||mode==="student_portal")&&!dataReadyForCurrentIdentity&&!dataLoadFailedForCurrentIdentity;
  const loadingScreen=(
    <div style={{position:"fixed",inset:0,display:"flex",alignItems:"center",justifyContent:"center",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",zIndex:9999}}>
      {/* :root background covers the strip iOS can leave uncovered below a fixed layer. */}
      <style>{`
        :root{background:#1A3DB5}
        .izi-z{animation:iziZ 2.4s infinite;transform-origin:50% 100%;transform-box:fill-box}
        .izi-dot{animation:iziDrop 2.4s infinite}
        @keyframes iziZ{0%{transform:scaleY(0);opacity:0}22%{transform:scaleY(1.08);opacity:1}30%,90%{transform:scaleY(1);opacity:1}100%{opacity:0}}
        @keyframes iziDrop{0%,20%{transform:translateY(-105px);opacity:0}40%{transform:translateY(0);opacity:1}48%{transform:translateY(-18px)}56%,90%{transform:translateY(0);opacity:1}100%{opacity:0}}
        @keyframes iziDot{0%,80%,100%{transform:scale(0.4);opacity:0.3}40%{transform:scale(1);opacity:1}}
        @media (prefers-reduced-motion:reduce){.izi-z,.izi-dot{animation:none}}
      `}</style>
      <svg role="img" aria-label="Cargando izicoach" width="62" height="90" viewBox="187 -2 191 277" fill="#65CE5A" style={{overflow:"visible"}}>
        <circle className="izi-dot" cx="287" cy="33" r="34"/>
        <path className="izi-z" d="M187 88Q233 97 282 97Q332 97 377.5 88V150Q348 164 323 184L296 201.5Q338 203 377.5 211V273.5Q332 264 282 264Q233 264 187 273.5V210.5Q230 190 267 160Q227 159 187 150Z"/>
      </svg>
      <div style={{position:"absolute",top:"calc(50% + 68px)",left:0,right:0,display:"flex",gap:8,justifyContent:"center"}}>
        {[0,1,2].map(i=>(
          <div key={i} style={{width:10,height:10,borderRadius:"50%",background:"#65CE5A",animation:`iziDot 1.2s ease-in-out ${i*0.2}s infinite`}}/>
        ))}
      </div>
    </div>
  );

  if(loadingAuth||checkingProfile) return loadingScreen;

  // Account Access Control Phase C.1 — top-level lockout/error gate. Placed
  // after identity resolution has actually completed (loadingAuth/
  // checkingProfile both false above) and before awaitingBusinessData/
  // dataLoadFailedForCurrentIdentity/the operational mode branches below, so
  // that: (a) a blocked/deactivated coach or blocked student never sits in
  // awaitingBusinessData forever (their data effects deliberately never flip
  // dataReady/dataLoadFailed — see the gated effects above), and (b) neither
  // ever reaches the (mode==="coach_new"||mode==="coach")&&!onboarded
  // onboarding branch further below, since a blocked/deactivated coach's
  // local `onboarded` was never fetched (resolveSession skips that query for
  // them) and defaults to false. No operational component (Dashboard/Chat/
  // StudentApp/etc.) or its Realtime subscriptions ever mounts past this
  // point for a restricted account — by construction, since this return
  // happens before any of them are referenced in the render tree.
  if(accountStatusError){
    return <AccountLockout kind="error" onRetry={refreshAccountStatus} onSignOut={handleLogout}/>;
  }
  if(mode==="coach"&&(accountStatus?.coach==="blocked"||accountStatus?.coach==="deactivated")){
    return <AccountLockout kind={accountStatus.coach==="blocked"?"coach_blocked":"coach_deactivated"} onRetry={refreshAccountStatus} onSignOut={handleLogout}/>;
  }
  if(mode==="student_portal"&&accountStatus?.student==="blocked"){
    return <AccountLockout kind="student_blocked" onRetry={refreshAccountStatus} onSignOut={handleLogout}/>;
  }
  // Bug #3 — confirmed invitee not linked yet (server-side pending_invite): never coach_new/onboarding,
  // never any coach_data/business hydration. "single" → explicit accept_my_pending_invite(); "multiple" →
  // nothing is picked automatically; only a specific ?invite=CODE in the URL can be accepted, explicitly,
  // through the existing accept_student_invite(code).
  if(mode==="student_pending_invite"||mode==="student_invite_multiple"){
    const single=mode==="student_pending_invite";
    const urlCode=single?null:new URLSearchParams(window.location.search).get("invite");
    const accept=async()=>{
      setInviteAcceptFailed(false);
      const r=single?await acceptMyPendingInvite():await acceptInviteCode(urlCode);
      if(r&&r.failed) setInviteAcceptFailed(true);
    };
    return <AccountLockout kind={single?"invite_pending":"invite_multiple"} primaryLabel={!single&&urlCode?"Aceptar esta invitación":null}
      onRetry={single||urlCode?accept:null} onSignOut={async()=>{setInviteAcceptFailed(false);await handleLogout();}} failed={inviteAcceptFailed}/>;
  }

  if(awaitingBusinessData) return loadingScreen;

  if(dataLoadFailedForCurrentIdentity){
    return (
      <div style={{width:"100vw",height:"100vh",position:"fixed",top:0,left:0,display:"flex",alignItems:"center",justifyContent:"center",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",zIndex:9999,padding:24}}>
        <div style={{textAlign:"center",color:"#fff",maxWidth:320}}>
          <div style={{fontSize:32,fontWeight:900,letterSpacing:-2,marginBottom:16}}>
            izi<span style={{color:"#65CE5A"}}>coach</span>
          </div>
          <div style={{fontSize:15,fontWeight:700,marginBottom:8}}>No pudimos cargar tus datos</div>
          <div style={{fontSize:13,color:"rgba(255,255,255,0.7)",marginBottom:24,lineHeight:1.5}}>Hubo un problema de conexión con el servidor. Nada se modificó — probá de nuevo.</div>
          <button onClick={retryLoadData} style={{width:"100%",padding:"14px",borderRadius:14,border:"none",background:"#fff",color:"#1A3DB5",fontSize:15,cursor:"pointer",fontWeight:800}}>Reintentar</button>
        </div>
      </div>
    );
  }

  if(!user&&!mode) return (
    <div style={{width:"100%",height:"100%",display:"flex",flexDirection:"column"}}>
      <AuthFlow onLogin={async(u)=>{
        // Delegates to the shared resolveSession — the SIGNED_IN event that
        // onAuthStateChange fires right after this same login resolves is a no-op
        // (resolvedUserIdRef already matches), so the profile isn't fetched twice.
        await resolveSession({user:u});
      }} registerStudentFromInvite={registerStudentFromInvite} loginStudentFromInvite={loginStudentFromInvite}/>
    </div>
  );

  // Expand recurring classes into per-date instances for display
  const xClasses=expandClasses(classes);

  if(mode==="student_portal"){
    // Authority is exclusively the student_id resolveSession wrote from the
    // authenticated user's own student_auth row (see resolveSession.js) —
    // izi_student_id_raw is just its localStorage transport, never a fallback
    // source of identity. No email match, no students[0], no default/invented
    // student: if it doesn't match exactly, fail closed below.
    const storedStudentIdRaw=localStorage.getItem("izi_student_id_raw");
    const studentData=storedStudentIdRaw?students.find(s=>String(s.id)===storedStudentIdRaw):null;
    if(!studentData){
      return (
        <div style={{width:"100vw",height:"100vh",position:"fixed",top:0,left:0,display:"flex",alignItems:"center",justifyContent:"center",background:"linear-gradient(135deg,#0D1B4B,#1A3DB5)",zIndex:9999,padding:24}}>
          <div style={{textAlign:"center",color:"#fff",maxWidth:320}}>
            <div style={{fontSize:32,fontWeight:900,letterSpacing:-2,marginBottom:16}}>
              izi<span style={{color:"#65CE5A"}}>coach</span>
            </div>
            <div style={{fontSize:15,fontWeight:700,marginBottom:8}}>No pudimos cargar tu perfil de alumno</div>
            <div style={{fontSize:13,color:"rgba(255,255,255,0.7)",marginBottom:24,lineHeight:1.5}}>Contactá a tu entrenador.</div>
            <button onClick={async()=>{await authLogout();clearLocalStateExceptOutbox();}} style={{width:"100%",padding:"14px",borderRadius:14,border:"none",background:"#fff",color:"#1A3DB5",fontSize:15,cursor:"pointer",fontWeight:800}}>Cerrar sesión</button>
          </div>
        </div>
      );
    }
    return (
      <div style={{width:"100%",height:"100%",display:"flex",flexDirection:"column",background:C.bg,overflow:"hidden"}}>
        <StudentApp student={studentData} onExit={async()=>{await authLogout();clearLocalStateExceptOutbox();}} classes={xClasses} notifications={notifications} sendNotification={sendNotification} coachId={(()=>{try{const v=localStorage.getItem("izi_student_coach_id");return v?JSON.parse(v):null;}catch{return localStorage.getItem("izi_student_coach_id");}})()} students={students} families={families} expenses={expenses}/>
      </div>
    );
  }

  if(mode==="student_new") return (
    <div style={{width:"100%",height:"100%",display:"flex",flexDirection:"column",background:C.bg,overflow:"hidden"}}>
      <StudentApp student={students[students.length-1]||{id:99,name:"Alumno",avatar:"AL",sport:"",combos:[]}} onExit={()=>authLogout()} classes={xClasses} notifications={notifications} sendNotification={sendNotification}/>
    </div>
  );

  if(mode==="student") return (
    <div style={{width:"100%",height:"100%",display:"flex",flexDirection:"column",background:C.bg,overflow:"hidden"}}>
      <StudentApp student={{id:99,name:"Martina López",avatar:"ML",sport:"Tenis",phone:"0981 123 456",email:"alumno@test.com",combos:[{id:1,total:8,used:6,paid:true,date:"2026-06-01",amount:400000}]}} onExit={()=>authLogout()} classes={INIT_CLASSES} notifications={notifications} sendNotification={sendNotification}/>
    </div>
  );

  if((mode==="coach_new"||mode==="coach")&&!onboarded) return (
    <div style={{width:"100%",height:"100%",display:"flex",flexDirection:"column"}}>
      <OnboardingFlow onComplete={handleOnboardingComplete} saveFailed={onboardingSaveFailed}/>
    </div>
  );

  return (
    <div style={{width:"100%",height:"100%",display:"flex",flexDirection:"column",background:C.bg,overflow:"hidden",position:"relative"}}>
      {/* Status-bar scrim: the document scrolls, so once TopBar leaves the screen the content would pass under
          the transparent iOS status bar (Home Screen app). Height is var(--safe-top), i.e. 0 in Safari/desktop.
          zIndex 49: above the scrolled tab content, below the Chat conversation and the FABs (50), modal
          backdrops (99+) and full-screen screens (200+), which keep their own header color in that area. */}
      <div aria-hidden="true" style={{position:"fixed",top:0,left:0,right:0,height:"var(--safe-top)",background:"#000000",zIndex:49,pointerEvents:"none"}}/>
      <TopBar onExit={handleLogout} onConfig={()=>setShowConfig(true)}/>
      <div key={"cur-"+currency} style={{flex:1,minHeight:0,display:"flex",flexDirection:"column",position:"relative",overflow:"hidden",paddingBottom:"calc(var(--nav-h) + var(--safe-bottom))"}}>
        {tab==="dashboard"&&isFirstTime&&<EmptyDashboard onNewClass={()=>setShowNewClass(true)} onNewStudent={()=>setShowNewStudent(true)} onConfig={()=>setShowConfig(true)} coachName={coachProfile.name}/>}
        {tab==="dashboard"&&!isFirstTime&&<Dashboard students={students} classes={xClasses} onNavigate={handleNavigate} onNewClass={()=>setShowNewClass(true)} onNewStudent={()=>setShowNewStudent(true)} onInvite={()=>setShowInvite(true)} expenses={expenses} coachProfile={coachProfile} onRefresh={handleRefresh}/>}
        {tab==="students"&&<Students students={students} onAdd={()=>setShowNewStudent(true)} onUpdate={updateStudent} onAddStudentDirect={(s)=>setStudents(p=>[...p,s])} onDelete={(id)=>setStudents(p=>p.filter(s=>s.id!==id))} onChat={(s)=>{setChatTarget(s);setTab("chat");}} classes={xClasses} onInvite={()=>setShowInvite(true)} userId={user?.id} onInviteStudent={(s)=>setInviteTarget(s)} onRefresh={handleRefresh} families={families} setFamilies={setFamilies} getLatestClasses={()=>latestClassesRef.current} getLatestStudents={()=>latestStudentsRef.current}/>}
        {inviteTarget&&<InviteModal student={inviteTarget} userId={user?.id} coachName={coachProfile.name} onClose={()=>setInviteTarget(null)}/>}
        {tab==="agenda"&&<Agenda onReleaseAndRenew={releaseAndRenew} onAddComboDay={addComboDay} onAbsenceNotice={saveAbsenceNotices} students={students} classes={scheduleCards(xClasses)} rawClasses={classes} onSaveClass={handleSaveClass} onAttendance={handleAttendance} onAddStudent={(d)=>setStudents(p=>[...p,d])} courts={courts} packages={packages} onUpdateStudent={updateStudent} onUpdateStudentsBatch={commitStudentsBatch} isClassesWriteSettled={isClassesWriteSettled} onDeleteClass={handleDeleteClass} pendingReprog={pendingReprog} onClearPendingReprog={()=>setPendingReprog(null)} onAddPackage={(pkg)=>setPackages(p=>[...p,pkg])} onRefresh={handleRefresh}/>}
        {tab==="chat"&&<Chat key={user?.id||"no-user"} students={students} initialTarget={chatTarget} onClearTarget={()=>setChatTarget(null)} sendNotification={sendNotification} userId={user?.id} unreadChats={unreadChats} onMarkRead={(sid)=>setUnreadChats(p=>{const n={...p};delete n[String(sid)];return n;})}/>}
        {tab==="cobros"&&<Finances releaseRenewal={releaseRenewal} fusedRepair={fusedRepair} students={students} classes={xClasses} initialTab="payments" onUpdate={updateStudent} expenses={expenses} setExpenses={setExpenses} addIncome={addIncome} packages={packages} sendNotification={sendNotification} onAttendance={handleAttendance} families={families} onVoidMensualPayment={handleVoidMensualPayment} onRecordMensualPayment={handleRecordMensualPayment} onSaveMensualAmount={handleSaveMensualAmount} isStudentActiveNow={isStudentActiveNow}/>}
        {tab==="finanzas"&&<Finances students={students} classes={xClasses} initialTab="expenses" onUpdate={updateStudent} expenses={expenses} setExpenses={setExpenses} addIncome={addIncome} packages={packages} onEditLinkedMensualIncome={handleEditLinkedMensualIncome}/>}
        {showNewClass&&<NewClassModal onClose={()=>{setShowNewClass(false);if(classes.length===0)setTab("agenda");}} onSave={handleSaveClass} existingClasses={xClasses} students={students} dateLabel="Nueva clase" onCreateStudent={(d)=>setStudents(p=>[...p,d])} courts={courts} packages={packages} onAddPackage={(pkg)=>setPackages(p=>[...p,pkg])}/>}
        {showNewStudent&&<NewStudentModal onClose={()=>setShowNewStudent(false)} onSave={(d)=>setStudents(p=>[...p,{id:Date.now(),...d}])}/>}
        {showConfig&&<ConfigScreen onClose={()=>{setShowConfig(false);setConfigInitialTab(null);}} courts={courts} setCourts={setCourts} packages={packages} setPackages={setPackages} families={families} setFamilies={setFamilies} students={students} onUpdateStudent={updateStudent} onAddStudent={(s)=>setStudents(p=>[...p,s])} coachProfile={coachProfile} onSaveProfile={saveCoachProfile} initialTab={configInitialTab}/>}
        {/* Home «INVITAR ALUMNOS»: pick an active student, then the per-student InviteModal (real link + QR).
            Replaces the former general sheet (decorative QR, /join link with no route). */}
        {showInvite&&<InviteStudentPicker students={students.filter(isStudentActive)} onClose={()=>setShowInvite(false)} onPick={(s)=>{setShowInvite(false);setInviteTarget(s);}}/>}
      </div>
      <NavBar tabs={coachTabs} active={tab} onSelect={(t)=>{setTab(t);}} zIdx={100} badges={{chat:Object.values(unreadChats).reduce((a,b)=>a+b,0)||0}}/>
      <SyncStatusBanner coachId={user?.id} C={C} rawSetters={rawSetters} isStillActive={()=>activeIdentityRef.current===user?.id}/>
    </div>
  );
}
