// ============================================
// quiz.js — Quiz engine: start, render, answer,
//            submit, timer, answer review, auto-save
// Depends on: api.js, state.js, utils.js, router.js
// ============================================

// ==========================================
// MATCHING QUESTION SHUFFLE & GRADING HELPERS
// ==========================================
function _getShuffledMatchingIndices(q) {
  const pairs = Array.isArray(q?.options) ? q.options : [];
  const n = pairs.length;
  if (n <= 1) return pairs.map((_, i) => i);

  if (Array.isArray(q._shuffledRightIndices) && q._shuffledRightIndices.length === n) {
    return q._shuffledRightIndices;
  }

  const indices = pairs.map((_, i) => i);
  // Fisher-Yates shuffle with guarantee that order differs from identity [0, 1, ..., n-1]
  for (let attempt = 0; attempt < 10; attempt++) {
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    const isSameOrder = indices.every((val, idx) => val === idx);
    if (!isSameOrder) break;
  }
  // Final deterministic fallback if random stayed identical
  if (indices.every((val, idx) => val === idx)) {
    const first = indices.shift();
    indices.push(first);
  }

  q._shuffledRightIndices = indices;
  return indices;
}

function _isMatchingPairCorrect(pairs, leftIdx, selectedRightIdx) {
  if (!Array.isArray(pairs)) return false;
  if (selectedRightIdx === undefined || selectedRightIdx === null || Number.isNaN(selectedRightIdx)) return false;
  if (selectedRightIdx === leftIdx) return true;

  const expectedPair = pairs[leftIdx];
  const chosenPair = pairs[selectedRightIdx];
  if (!expectedPair || !chosenPair) return false;

  const expectedRight = String(typeof expectedPair === 'object' ? (expectedPair.right ?? '') : expectedPair).trim();
  const chosenRight = String(typeof chosenPair === 'object' ? (chosenPair.right ?? '') : chosenPair).trim();
  return expectedRight !== '' && expectedRight === chosenRight;
}

// ==========================================
// QUIZ PROGRESS STORAGE HELPERS
// ==========================================
function getQuizStorageKey(quizId) {
  const username = state.user?.username || 'user';
  return `iqt_quiz_saved_${username.toLowerCase()}_${quizId}`;
}

function saveQuizProgress() {
  const quiz = state.currentQuiz;
  if (!quiz || quiz.isReviewMode) return;
  try {
    const key = getQuizStorageKey(quiz.quizId);
    const payload = {
      quizId: quiz.quizId,
      materialId: quiz.materialId,
      currentIndex: quiz.currentIndex,
      answers: quiz.answers,
      score: quiz.score,
      timeLeft: quiz.timeLeft,
      totalQuestions: quiz.questions.length,
      savedAt: Date.now()
    };
    localStorage.setItem(key, JSON.stringify(payload));
  } catch (e) {
    console.warn('Failed to save quiz progress to localStorage', e);
  }
}

function loadSavedQuizProgress(quizId) {
  try {
    const key = getQuizStorageKey(quizId);
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (data && data.quizId === quizId) {
      return data;
    }
  } catch (e) {}
  return null;
}

function clearSavedQuizProgress(quizId) {
  try {
    const key = getQuizStorageKey(quizId);
    localStorage.removeItem(key);
  } catch (e) {}
}

function confirmResetQuizProgress() {
  const quiz = state.currentQuiz;
  if (!quiz) return;

  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  modal.id = 'resetQuizModal';
  modal.innerHTML = `
    <div class="glass modal-content" style="max-width: 440px; text-align: center;">
      <div style="font-size: 2.8rem; margin-bottom: 12px;">🔄</div>
      <h3 style="margin-bottom: 12px;">إعادة بدء الاختبار من الصفر</h3>
      <p style="margin-bottom: 20px; color: var(--text-muted); line-height: 1.6;">
        هل أنت متأكد من رغبتك في مسح كافة الإجابات السابقة والبدء من السؤال الأول من جديد؟
      </p>
      <div class="modal-footer" style="justify-content: center; gap: 12px;">
        <button type="button" class="btn btn-secondary" onclick="document.getElementById('resetQuizModal')?.remove()">
          إلغاء ومتابعة الحل
        </button>
        <button type="button" class="btn btn-primary" style="background: var(--danger); border-color: var(--danger);" onclick="document.getElementById('resetQuizModal')?.remove(); resetCurrentQuizProgress();">
          نعم، إعادة البدء
        </button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
}

function resetCurrentQuizProgress() {
  const quiz = state.currentQuiz;
  if (!quiz) return;

  clearSavedQuizProgress(quiz.quizId);
  quiz.answers = new Array(quiz.questions.length).fill(null);
  quiz.questions.forEach(q => { if (q && q._shuffledRightIndices) delete q._shuffledRightIndices; });
  quiz.currentIndex = 0;
  quiz.score = 0;
  quiz.resumedFromSaved = false;
  quiz.answerConfirmed = false;

  // Reset timer
  if (quiz.timerInterval) clearInterval(quiz.timerInterval);
  const quizRecord = state.quizzes[quiz.materialId];
  const mat = state.allMaterials.find(m => m.material_id === quiz.materialId);
  let timeLimitMins = quizRecord?.time_limit ? parseInt(quizRecord.time_limit) : 0;
  if (mat && mat.content) {
    try {
      const settings = JSON.parse(mat.content);
      if (settings.time_limit !== undefined) timeLimitMins = parseInt(settings.time_limit);
    } catch(e) {}
  }
  const timeLimitSecs = timeLimitMins > 0 ? timeLimitMins * 60 : 0;
  quiz.timeLeft = quiz.isReviewMode ? 60 : timeLimitSecs;
  if (timeLimitSecs > 0 || quiz.isReviewMode) startQuizTimer();

  renderQuizQuestion();
  showToast('تمت إعادة ضبط الاختبار بنجاح والبدء من السؤال الأول');
}

// ==========================================
// START QUIZ
// ==========================================
async function startQuiz(materialId, quizId, isReviewMode = false) {
  if (!quizId) {
    showToast('هذا الاختبار غير مجهز بعد. تواصل مع المعلم.', 'error');
    return;
  }

  // If user is a student, ensure quiz is visible
  if (state.user?.role !== 'admin') {
    const mat = state.allMaterials.find(m => String(m.material_id) === String(materialId));
    if (mat && mat.is_hidden) {
      showToast('عذراً، هذا الاختبار غير متاح حالياً للطلاب.', 'error');
      return;
    }
  }

  // Clear any timer left over from a previous attempt
  if (state.currentQuiz?.timerInterval) {
    clearInterval(state.currentQuiz.timerInterval);
  }

  showLoading();

  try {
    let questions = [];

    if (MOCK_MODE) {
      questions = [
        {
          question_id: 'q1', type: 'mcq',
          question_text: 'What is a variable?',
          options: ['A data container', 'A function', 'A loop', 'Nothing'],
          correct_answer: 0, points: 2,
          explanation: 'A variable is a named storage location in memory used to hold a value that can change during program execution.'
        },
        {
          question_id: 'q2', type: 'true_false',
          question_text: 'Python is a compiled language.',
          options: ['True', 'False'],
          correct_answer: 1, points: 1,
          explanation: 'Python is an interpreted language — its code is executed line by line at runtime without a separate compilation step.'
        },
        {
          question_id: 'q3', type: 'mcq',
          question_text: 'Which data structure uses LIFO order?',
          options: ['Queue', 'Stack', 'Array', 'Tree'],
          correct_answer: 1, points: 2,
          explanation: 'A Stack follows Last-In First-Out (LIFO) — the last element added is the first one removed.'
        },
        {
          question_id: 'q4', type: 'essay',
          question_text: 'Explain recursion in your own words and give one real-world example.',
          options: null, correct_answer: null, points: 5, explanation: null
        }
      ];
    } else {
      const res = await API.get('getQuestions', { quizId });
      if (res.success) questions = res.questions;
    }

    // -------------------------------------------------------
    // FIX: Google Sheets stores arrays as JSON strings.
    // Parse options / correct_answer if they come back as strings.
    // -------------------------------------------------------
    questions = questions.map(q => {
      let options = q.options;
      let correct = q.correct_answer;
      if (typeof options === 'string') {
        try { options = JSON.parse(options); } catch { options = null; }
      }
      if (typeof correct === 'string' && correct !== '') {
        try { correct = JSON.parse(correct); } catch { /* keep as-is */ }
      }
      return { ...q, options, correct_answer: correct };
    });

    if (!questions.length) {
      hideLoading();
      showToast('لا توجد أسئلة في هذا الاختبار بعد.', 'error');
      return;
    }

    // Get time limit (minutes → seconds) from cached quiz record or material content
    const quizRecord = state.quizzes[materialId];
    const mat = state.allMaterials.find(m => m.material_id === materialId);
    let timeLimitMins = quizRecord?.time_limit ? parseInt(quizRecord.time_limit) : 0;
    
    if (mat && mat.content) {
      try {
        const settings = JSON.parse(mat.content);
        if (settings.time_limit !== undefined) {
          timeLimitMins = parseInt(settings.time_limit);
        }
      } catch(e) {}
    }

    const timeLimitSecs = timeLimitMins > 0 ? timeLimitMins * 60 : 0;

    // Check for saved quiz progress
    const savedProg = loadSavedQuizProgress(quizId);
    let initialAnswers = new Array(questions.length).fill(null);
    let initialIndex = 0;
    let initialTimeLeft = isReviewMode ? 60 : timeLimitSecs;
    let isResumed = false;

    if (savedProg && !isReviewMode) {
      if (Array.isArray(savedProg.answers) && savedProg.answers.length === questions.length) {
        initialAnswers = savedProg.answers;
      }
      if (typeof savedProg.currentIndex === 'number' && savedProg.currentIndex >= 0 && savedProg.currentIndex < questions.length) {
        initialIndex = savedProg.currentIndex;
      }
      if (timeLimitSecs > 0 && typeof savedProg.timeLeft === 'number' && savedProg.timeLeft > 0) {
        initialTimeLeft = savedProg.timeLeft;
      }
      const hasAnyAnswer = initialAnswers.some(a => a !== null && a !== undefined);
      if (hasAnyAnswer || initialIndex > 0) {
        isResumed = true;
      }
    }

    state.currentQuiz = {
      materialId,
      quizId,
      questions,
      currentIndex: initialIndex,
      answers: initialAnswers,
      score: 0,
      maxScore: questions.reduce((acc, q) => acc + (q.points || 1), 0),
      timeLeft: initialTimeLeft,
      timerInterval: null,
      isReviewMode,
      answerConfirmed: false,
      resumedFromSaved: isResumed
    };

    const quizTitle = mat?.title || quizRecord?.title || 'اختبار';
    if (typeof logStudentActivity === 'function') {
      logStudentActivity(
        'quiz_start',
        `بدء ${quizTitle}`,
        isReviewMode ? `وضع المراجعة (${questions.length} سؤال)` : `وضع الامتحان (${questions.length} سؤال)`,
        `يؤدي اختبار: ${quizTitle}`
      );
    }

    navigateTo('quiz');
    renderQuizQuestion();
    if (timeLimitSecs > 0 || isReviewMode) startQuizTimer();

    if (isResumed) {
      showToast(`📌 تم استئناف تقدمك المحفوظ في الاختبار (السؤال ${initialIndex + 1} من ${questions.length})`);
    }

  } catch (err) {
    showToast('خطأ في تحميل الاختبار', 'error');
    console.error(err);
  } finally {
    hideLoading();
  }
}

// ==========================================
// TIMER
// ==========================================
function startQuizTimer() {
  const quiz = state.currentQuiz;
  if (quiz.timerInterval) clearInterval(quiz.timerInterval);

  quiz.timerInterval = setInterval(() => {
    if (quiz.timeLeft > 0) {
      quiz.timeLeft--;
      updateTimerDisplay();
    }
    
    if (quiz.timeLeft <= 0) {
      clearInterval(quiz.timerInterval);
      quiz.timerInterval = null;
      if (!quiz.isReviewMode) {
        showToast('⏰ انتهى الوقت! جاري تسليم الاختبار...', 'error');
        submitQuiz();
      } else {
        showToast('⏰ انتهى الوقت المخصص للسؤال', 'error');
        if (!quiz.answerConfirmed) {
          nextQuestion(true); // force advance with no answer
        }
      }
    }
  }, 1000);
}

function _fmtTime(totalSecs) {
  const m = Math.floor(totalSecs / 60).toString().padStart(2, '0');
  const s = (totalSecs % 60).toString().padStart(2, '0');
  return `${m}:${s}`;
}

function updateTimerDisplay() {
  const el = document.getElementById('quizTimerEl');
  if (!el || !state.currentQuiz) return;
  const t = state.currentQuiz.timeLeft;
  el.textContent = _fmtTime(t);
  if (t <= 60) {
    el.style.color = 'var(--danger)';
    el.style.fontWeight = '900';
    el.style.animation = 'pulse 0.8s infinite';
  } else if (t <= 180) {
    el.style.color = 'var(--warning)';
  }
}

// ==========================================
// RENDER QUESTION
// ==========================================
function renderQuizQuestion() {
  const quiz = state.currentQuiz;

  if (!quiz || !quiz.questions.length) {
    $('quizContent').innerHTML = `
      <div class="glass text-center" style="padding: 60px;">
        <p>لا توجد أسئلة في هذا الاختبار بعد.</p>
        <button class="btn btn-primary mt-4" onclick="navigateTo('dashboard')">العودة للوحة التحكم</button>
      </div>`;
    return;
  }

  const q = quiz.questions[quiz.currentIndex];
  const prevAns = quiz.answers[quiz.currentIndex]; // previously recorded answer (for going back/jumping)

  if (quiz.isReviewMode && !quiz.answerConfirmed) {
    quiz.timeLeft = 60;
    startQuizTimer();
  }

  // Answered count calculation
  const answeredCount = quiz.questions.filter((_, i) => {
    const a = quiz.answers[i];
    if (!a || a.answer === null || a.answer === undefined || a.answer === '') return false;
    if (Array.isArray(a.answer) && a.answer.length === 0) return false;
    return true;
  }).length;

  // Question navigation chips (quick jumping to ANY question)
  const navChipsHtml = quiz.questions.map((_, i) => {
    let chipCls = 'q-chip';
    const isCur = i === quiz.currentIndex;
    const a = quiz.answers[i];
    const isAnswered = a && a.answer !== null && a.answer !== undefined && a.answer !== '' && (!Array.isArray(a.answer) || a.answer.length > 0);

    if (quiz.isReviewMode) {
      if (a && a.answer !== null && a.answer !== undefined) {
        chipCls += a.isCorrect ? ' correct' : ' wrong';
      }
    } else {
      // EXAM MODE: NEVER show correct or wrong! Only answered / active
      if (isAnswered) chipCls += ' answered';
    }
    if (isCur) chipCls += ' active';

    return `<button type="button" class="${chipCls}" onclick="jumpToQuestion(${i})" title="السؤال ${i + 1}${isAnswered ? ' (تمت الإجابة)' : ' (لم تتم الإجابة)'}">${i + 1}</button>`;
  }).join('');

  // Progress dots (also clickable)
  const progressHtml = quiz.questions.map((_, i) => {
    let dotCls = 'quiz-progress-dot';
    const isCur = i === quiz.currentIndex;
    const a = quiz.answers[i];
    const isAnswered = a && a.answer !== null && a.answer !== undefined && a.answer !== '' && (!Array.isArray(a.answer) || a.answer.length > 0);

    if (quiz.isReviewMode) {
      if (a && a.answer !== null && a.answer !== undefined) {
        dotCls += a.isCorrect ? ' correct' : ' wrong';
      }
    } else {
      // EXAM MODE: NEVER show correct or wrong! Only answered / active
      if (isAnswered) dotCls += ' answered';
    }
    if (isCur) dotCls += ' active';

    return `<div class="${dotCls}" onclick="jumpToQuestion(${i})" style="cursor:pointer;" title="السؤال ${i + 1}"></div>`;
  }).join('');

  // Question body
  const isAdminUser = String(state.user?.role || '').toLowerCase() === 'admin';
  const hasCurrentAns = (() => {
    if (!prevAns || prevAns.answer === null || prevAns.answer === undefined) return false;
    if (typeof prevAns.answer === 'string') return prevAns.answer.trim() !== '';
    if (Array.isArray(prevAns.answer)) return prevAns.answer.length > 0;
    return true;
  })();
  const canRevealReviewAnswer = quiz.isReviewMode && quiz.answerConfirmed && (isAdminUser || hasCurrentAns);

  let questionHtml = '';
  if (q.type === 'mcq' || q.type === 'true_false') {
    const labels = q.type === 'true_false' ? (Array.isArray(q.options) && q.options.length ? q.options : ['صح', 'خطأ']) : q.options;
    questionHtml = `
      <div class="options-grid">
        ${labels.map((opt, i) => {
          let extraClass = prevAns?.answer === i ? 'selected' : '';
          // Only show correct/wrong in Review Mode when confirmed AND answered (or Admin)!
          if (canRevealReviewAnswer) {
            if (i === q.correct_answer) extraClass += ' correct';
            else if (prevAns?.answer === i) extraClass += ' wrong';
          }
          return `
          <div class="option-item ${extraClass}"
               ${(quiz.isReviewMode && quiz.answerConfirmed) ? '' : `onclick="selectOption(${i})"`} data-index="${i}">
            <div class="option-radio"></div>
            <span>${opt}</span>
          </div>`;
        }).join('')}
      </div>`;
  } else if (q.type === 'essay') {
    questionHtml = `
      <textarea class="essay-textarea" id="essayAnswer"
        placeholder="اكتب إجابتك هنا..." ${(quiz.isReviewMode && quiz.answerConfirmed) ? 'readonly' : ''}
        oninput="onEssayInput()">${prevAns?.answer || ''}</textarea>`;
  } else if (q.type === 'matching') {
    const pairs = Array.isArray(q.options) ? q.options : [];
    const shuffledRightIndices = _getShuffledMatchingIndices(q);
    questionHtml = `
      <div class="matching-container">
        ${pairs.map((pair, i) => {
          let rightSide = '';
          if (quiz.isReviewMode && quiz.answerConfirmed) {
            const userAns = prevAns?.answer?.find(a => a.left === i)?.right;
            const hasPairAns = userAns !== undefined && userAns !== null && pairs[userAns] !== undefined;
            if (!isAdminUser && !hasPairAns) {
              rightSide = `
                <div style="margin-top:8px; padding:10px; border-radius:8px; background: rgba(100, 116, 139, 0.1); border: 1px solid var(--border); color: var(--text-muted); font-size: 0.85rem; font-weight: 600;">
                  🔒 لم يتم الاختيار (الإجابة مخفية)
                </div>
              `;
            } else {
              const isCorrect = _isMatchingPairCorrect(pairs, i, userAns);
              const rightText = hasPairAns
                ? (typeof pairs[userAns] === 'object' ? pairs[userAns].right : pairs[userAns])
                : 'لم يتم الاختيار';
              const correctText = typeof pair === 'object' ? pair.right : pair;
              rightSide = `
                <div style="margin-top:8px; padding:10px; border-radius:8px; background: ${isCorrect ? 'var(--success)' : 'var(--danger)'}; color: white; font-size: 0.9rem;">
                  ${isCorrect ? '✓ ' : '✗ '}${rightText}
                </div>
                ${!isCorrect ? `
                  <div style="margin-top:6px; padding:8px 10px; border-radius:8px; background: rgba(16, 185, 129, 0.12); border: 1px solid rgba(16, 185, 129, 0.35); color: #047857; font-size: 0.85rem; font-weight: 700;">
                    ✓ الإجابة الصحيحة: ${correctText}
                  </div>
                ` : ''}
              `;
            }
          } else {
            const selectedRight = prevAns?.answer?.find(a => a.left === i)?.right;
            rightSide = `
              <select class="match-select" id="match-${i}" onchange="onMatchingChange()">
                <option value="">اختر المطابقة...</option>
                ${shuffledRightIndices.map(origIdx => {
                  const p = pairs[origIdx];
                  const label = typeof p === 'object' ? p.right : p;
                  return `<option value="${origIdx}" ${selectedRight === origIdx ? 'selected' : ''}>${label}</option>`;
                }).join('')}
              </select>
            `;
          }

          return `
          <div class="match-item">
            <strong>${typeof pair === 'object' ? pair.left : pair}</strong>
            ${rightSide}
          </div>`;
        }).join('')}
      </div>`;
  }

  let explanationHtml = '';
  if (canRevealReviewAnswer) {
    const essayModelAns = (q.type === 'essay' && typeof q.correct_answer === 'string' && q.correct_answer.trim() && q.correct_answer.trim() !== 'null')
      ? q.correct_answer.trim()
      : '';
    const expText = (q.explanation && String(q.explanation).trim()) ? String(q.explanation).trim() : '';

    if (essayModelAns || expText) {
      explanationHtml = `
        <div style="margin-top:20px; padding:16px; border-radius:10px; background:rgba(16,185,129,0.06); border:1px solid rgba(16,185,129,0.25); border-right:4px solid var(--success); text-align:right;">
          ${essayModelAns ? `
            <div style="margin-bottom:${expText && expText !== essayModelAns ? '10px' : '0'};">
              <strong style="color:#059669; font-size:0.95rem;">✅ الإجابة النموذجية:</strong>
              <p style="margin-top:6px; font-size:0.92rem; line-height:1.65; white-space:pre-line;">${essayModelAns}</p>
            </div>
          ` : ''}
          ${expText && expText !== essayModelAns ? `
            <div>
              <strong style="color:var(--primary); font-size:0.95rem;">💡 ${q.type === 'essay' && !essayModelAns ? 'الإجابة النموذجية والتعليل:' : 'التعليل:'}</strong>
              <p style="margin-top:6px; font-size:0.92rem; line-height:1.65; white-space:pre-line;">${expText}</p>
            </div>
          ` : ''}
        </div>
      `;
    }
  } else if (quiz.isReviewMode && quiz.answerConfirmed) {
    explanationHtml = `
      <div style="margin-top:16px; padding:12px 16px; border-radius:10px; background:rgba(100,116,139,0.08); border:1px solid var(--border); color:var(--text-muted); font-size:0.86rem; font-weight:600; text-align:right;">
        🔒 لم يتم الإجابة على هذا السؤال — الإجابة الصحيحة والتعليل مخفيان.
      </div>
    `;
  }

  // Timer badge
  const timerHtml = quiz.timeLeft > 0 ? `
    <div style="display:inline-flex; align-items:center; gap:6px; padding:5px 14px;
                background:rgba(99,102,241,0.09); border-radius:20px;
                font-size:0.9rem; font-weight:700; color:var(--primary);">
      ${ICONS.clock}
      <span id="quizTimerEl">${_fmtTime(quiz.timeLeft)}</span>
    </div>` : '';

  let nextBtnText = quiz.currentIndex === quiz.questions.length - 1 ? 'إنهاء وتسليم الاختبار' : 'التالي';
  let nextBtnIcon = quiz.currentIndex === quiz.questions.length - 1 ? ICONS.checkCircle : ICONS.arrowLeft;
  if (quiz.isReviewMode && !quiz.answerConfirmed) {
    nextBtnText = 'تأكيد الإجابة';
    nextBtnIcon = ICONS.check;
  }

  // Resume notice banner if student has saved progress or answered questions
  const showResumeNotice = !quiz.isReviewMode && (quiz.resumedFromSaved || answeredCount > 0);
  const resumeNoticeHtml = showResumeNotice ? `
    <div class="quiz-resume-banner">
      <span style="display:flex; align-items:center; gap:8px; font-weight:600; color:var(--primary);">
        <span>💾</span>
        <span>يتم حفظ تقدمك وإجاباتك تلقائياً. يمكنك الخروج والعودة للاختبار في أي وقت.</span>
      </span>
      <button type="button" class="btn btn-secondary" onclick="confirmResetQuizProgress()" style="padding:4px 12px; font-size:0.8rem; border-color:rgba(239,68,68,0.3); color:var(--danger); font-weight:700;">
        🔄 إعادة البدء من جديد
      </button>
    </div>
  ` : '';

  $('quizContent').innerHTML = `
    <div class="glass question-card">
      ${resumeNoticeHtml}

      <!-- Question Navigator Bar -->
      <div class="quiz-nav-container">
        <div class="quiz-nav-header">
          <span style="font-weight:700; color:var(--text); display:flex; align-items:center; gap:6px;">
            ${ICONS.quiz} التنقل بين الأسئلة (${quiz.questions.length} سؤال)
          </span>
          <div style="display:flex; align-items:center; gap:10px;">
            <span id="quizAnsweredBadge" style="font-weight:600; color:var(--primary);">
              ${answeredCount} من ${quiz.questions.length} تمت الإجابة
            </span>
            ${!quiz.isReviewMode ? `
              <button type="button" class="btn btn-secondary" onclick="confirmSubmitQuiz()" style="padding:4px 10px; font-size:0.8rem; border-radius:8px;">
                ${ICONS.checkCircle} تسليم الاختبار
              </button>
            ` : ''}
          </div>
        </div>
        <div class="quiz-nav-chips" id="quizNavChips">
          ${navChipsHtml}
        </div>
      </div>

      <div class="quiz-progress">${progressHtml}</div>

      <div style="display:flex; justify-content:space-between; align-items:center;
                  margin-bottom:20px; flex-wrap:wrap; gap:8px;">
        <span style="color:var(--text-muted); font-size:0.95rem; font-weight:600;">
          السؤال ${quiz.currentIndex + 1} من ${quiz.questions.length}
        </span>
        <div style="display:flex; align-items:center; gap:12px;">
          ${timerHtml}
          <span style="color:var(--primary); font-weight:700;">
            ${q.points || 1} نقطة
          </span>
        </div>
      </div>

      <div class="question-text">${q.question_text}</div>
      ${questionHtml}
      ${explanationHtml}

      <div style="margin-top:32px; display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap;">
        <div style="display:flex; gap:10px; align-items:center;">
          ${quiz.currentIndex > 0
            ? `<button class="btn btn-secondary" onclick="prevQuestion()">${ICONS.arrowRight} السابق</button>`
            : ''}
          ${!quiz.isReviewMode ? `
            <button type="button" class="btn btn-secondary" onclick="confirmResetQuizProgress()" style="font-size:0.85rem; color:var(--text-muted);" title="مسح التقدم المحفوظ والبدء من السؤال الأول">
              🔄 إعادة التقدم
            </button>
          ` : ''}
        </div>

        <div style="display:flex; gap:10px;">
          ${!quiz.isReviewMode && quiz.currentIndex !== quiz.questions.length - 1 ? `
            <button class="btn btn-secondary" onclick="confirmSubmitQuiz()" style="font-size:0.9rem;">
              تسليم الآن
            </button>
          ` : ''}
          <button class="btn btn-primary" onclick="nextQuestion()">
            ${nextBtnText} ${nextBtnIcon}
          </button>
        </div>
      </div>
    </div>`;
}

// ==========================================
// NAVIGATION & ANSWER HANDLING
// ==========================================
function selectOption(index) {
  document.querySelectorAll('.option-item').forEach(el => el.classList.remove('selected'));
  const target = document.querySelector(`.option-item[data-index="${index}"]`);
  if (target) target.classList.add('selected');

  if (!state.currentQuiz?.isReviewMode) {
    saveCurrentAnswer(false);
    updateNavChips();
  }
}

function onEssayInput() {
  if (!state.currentQuiz?.isReviewMode) {
    saveCurrentAnswer(false);
    updateNavChips();
  }
}

function onMatchingChange() {
  if (!state.currentQuiz?.isReviewMode) {
    saveCurrentAnswer(false);
    updateNavChips();
  }
}

function updateNavChips() {
  const quiz = state.currentQuiz;
  if (!quiz) return;

  const answeredCount = quiz.questions.filter((_, i) => {
    const a = quiz.answers[i];
    if (!a || a.answer === null || a.answer === undefined || a.answer === '') return false;
    if (Array.isArray(a.answer) && a.answer.length === 0) return false;
    return true;
  }).length;

  const badge = $('quizAnsweredBadge');
  if (badge) {
    badge.textContent = `${answeredCount} من ${quiz.questions.length} تمت الإجابة`;
  }

  const currentChip = document.querySelectorAll('.q-chip')[quiz.currentIndex];
  const currentDot = document.querySelectorAll('.quiz-progress-dot')[quiz.currentIndex];
  const a = quiz.answers[quiz.currentIndex];
  const isAnswered = a && a.answer !== null && a.answer !== undefined && a.answer !== '' && (!Array.isArray(a.answer) || a.answer.length > 0);

  if (currentChip) {
    if (isAnswered) {
      currentChip.classList.add('answered');
    } else {
      currentChip.classList.remove('answered');
    }
  }
  if (currentDot) {
    if (isAnswered) {
      currentDot.classList.add('answered');
    } else {
      currentDot.classList.remove('answered');
    }
  }
}

function saveCurrentAnswer(showAlert = false) {
  const quiz = state.currentQuiz;
  if (!quiz || !quiz.questions || !quiz.questions[quiz.currentIndex]) return false;
  const q = quiz.questions[quiz.currentIndex];

  let answer = null;
  let isCorrect = false;
  let hasAnswer = false;

  if (q.type === 'mcq' || q.type === 'true_false') {
    const selected = document.querySelector('.option-item.selected');
    if (selected) {
      answer = parseInt(selected.dataset.index, 10);
      isCorrect = answer === q.correct_answer;
      hasAnswer = true;
    }
  } else if (q.type === 'essay') {
    const essayEl = $('essayAnswer');
    if (essayEl) {
      const val = essayEl.value.trim();
      if (val !== '') {
        answer = val;
        isCorrect = null; // pending manual evaluation
        hasAnswer = true;
      }
    }
  } else if (q.type === 'matching') {
    const pairs = Array.isArray(q.options) ? q.options : [];
    answer = [];
    let allCorrect = true;
    let anyFilled = false;
    pairs.forEach((_, i) => {
      const sel = $(`match-${i}`);
      if (sel && sel.value !== '') {
        anyFilled = true;
        const val = parseInt(sel.value, 10);
        answer.push({ left: i, right: val });
        if (!_isMatchingPairCorrect(pairs, i, val)) allCorrect = false;
      }
    });
    if (anyFilled) {
      hasAnswer = true;
      isCorrect = answer.length === pairs.length && allCorrect;
    }
  }

  if (hasAnswer) {
    const oldAns = quiz.answers[quiz.currentIndex];
    if (oldAns?.isCorrect) quiz.score -= (oldAns.points || 0);

    quiz.answers[quiz.currentIndex] = {
      question_id: q.question_id,
      type: q.type,
      answer,
      isCorrect,
      points: isCorrect ? (q.points || 1) : 0
    };

    if (isCorrect) quiz.score += (q.points || 1);
    saveQuizProgress();
    return true;
  } else {
    if (showAlert) {
      showToast('يرجى اختيار إجابة أولاً', 'error');
    }
    return false;
  }
}

function jumpToQuestion(targetIndex) {
  const quiz = state.currentQuiz;
  if (!quiz || targetIndex < 0 || targetIndex >= quiz.questions.length) return;
  if (targetIndex === quiz.currentIndex) return;

  if (!quiz.isReviewMode) {
    saveCurrentAnswer(false);
  }

  quiz.currentIndex = targetIndex;
  if (quiz.isReviewMode) {
    quiz.answerConfirmed = quiz.answers[quiz.currentIndex] !== null;
  }
  saveQuizProgress();
  renderQuizQuestion();
}

function prevQuestion() {
  const quiz = state.currentQuiz;
  if (!quiz || quiz.currentIndex <= 0) return;

  if (!quiz.isReviewMode) {
    saveCurrentAnswer(false);
  }

  quiz.currentIndex--;
  if (quiz.isReviewMode) {
    quiz.answerConfirmed = quiz.answers[quiz.currentIndex] !== null;
  }
  saveQuizProgress();
  renderQuizQuestion();
}

function nextQuestion(forceAdvance = false) {
  const quiz = state.currentQuiz;
  if (!quiz) return;
  const q = quiz.questions[quiz.currentIndex];

  // 1. Review Mode logic
  if (quiz.isReviewMode && !quiz.answerConfirmed) {
    let answer = null;
    let isCorrect = false;

    if (!forceAdvance) {
      if (q.type === 'mcq' || q.type === 'true_false') {
        const selected = document.querySelector('.option-item.selected');
        if (!selected) { showToast('يرجى اختيار إجابة أولاً', 'error'); return; }
        answer = parseInt(selected.dataset.index, 10);
        isCorrect = answer === q.correct_answer;
      } else if (q.type === 'essay') {
        answer = ($('essayAnswer')?.value || '').trim();
        isCorrect = null;
      } else if (q.type === 'matching') {
        const pairs = Array.isArray(q.options) ? q.options : [];
        answer = [];
        let allCorrect = true;
        let missing = false;
        pairs.forEach((_, i) => {
          const val = $(`match-${i}`).value;
          if (val === '') { missing = true; }
          const parsedVal = parseInt(val, 10);
          answer.push({ left: i, right: parsedVal });
          if (!_isMatchingPairCorrect(pairs, i, parsedVal)) allCorrect = false;
        });
        if (missing) { showToast('يرجى إكمال جميع المطابقات', 'error'); return; }
        isCorrect = allCorrect;
      }
    } else {
      answer = q.type === 'matching' ? [] : null;
      isCorrect = false;
    }

    quiz.answers[quiz.currentIndex] = {
      question_id: q.question_id,
      type: q.type,
      answer,
      isCorrect,
      points: isCorrect ? (q.points || 1) : 0
    };

    quiz.answerConfirmed = true;
    if (quiz.timerInterval) {
      clearInterval(quiz.timerInterval);
      quiz.timerInterval = null;
    }
    renderQuizQuestion();
    return;
  }

  // 2. Exam Mode logic
  if (!quiz.isReviewMode) {
    saveCurrentAnswer(false);
  }

  if (quiz.currentIndex < quiz.questions.length - 1) {
    quiz.currentIndex++;
    if (quiz.isReviewMode) {
      quiz.answerConfirmed = quiz.answers[quiz.currentIndex] !== null;
    }
    saveQuizProgress();
    renderQuizQuestion();
  } else {
    if (quiz.isReviewMode) {
      submitQuiz();
    } else {
      confirmSubmitQuiz();
    }
  }
}

// ==========================================
// SUBMIT CONFIRMATION & QUIZ SUBMISSION
// ==========================================
function confirmSubmitQuiz() {
  const quiz = state.currentQuiz;
  if (!quiz) return;

  if (!quiz.isReviewMode) {
    saveCurrentAnswer(false);
  }

  const answeredCount = quiz.questions.filter((_, i) => {
    const a = quiz.answers[i];
    if (!a || a.answer === null || a.answer === undefined || a.answer === '') return false;
    if (Array.isArray(a.answer) && a.answer.length === 0) return false;
    return true;
  }).length;

  const total = quiz.questions.length;
  const unansweredCount = total - answeredCount;

  closeSubmitConfirmModal();

  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  modal.id = 'submitConfirmModal';

  let modalBody = '';
  if (unansweredCount > 0) {
    modalBody = `
      <div style="font-size: 2.8rem; margin-bottom: 12px;">⚠️</div>
      <h3 style="margin-bottom: 12px; color: var(--warning);">تنبيه: أسئلة متبقية بدون إجابة</h3>
      <p style="margin-bottom: 16px; color: var(--text-muted); line-height: 1.6;">
        لقد قمت بالإجابة على <strong>${answeredCount}</strong> من أصل <strong>${total}</strong> سؤالاً.<br>
        يوجد <strong style="color: var(--danger); font-size: 1.1rem;">${unansweredCount}</strong> سؤالاً بدون إجابة.
      </p>
      <div style="font-size: 0.85rem; color: var(--text-muted); margin-bottom: 24px; line-height: 1.6;">
        يمكنك العودة إلى لوحة الأسئلة لإكمالها، أو التسليم الآن.<br>
        <span style="color: var(--warning); font-weight: 700;">ملاحظة: الأسئلة غير المجاب عنها ستظهر بعد التسليم بدون تصحيح أو تعليل.</span>
      </div>
      <div class="modal-footer" style="justify-content: center; gap: 12px;">
        <button type="button" class="btn btn-secondary" onclick="closeSubmitConfirmModal()">
          العودة للأسئلة
        </button>
        <button type="button" class="btn btn-primary" style="background: var(--danger); border-color: var(--danger);" onclick="closeSubmitConfirmModal(); submitQuiz();">
          تسليم على أي حال
        </button>
      </div>
    `;
  } else {
    modalBody = `
      <div style="font-size: 2.8rem; margin-bottom: 12px;">📝</div>
      <h3 style="margin-bottom: 12px;">تأكيد تسليم الاختبار</h3>
      <p style="margin-bottom: 16px; color: var(--text-muted); line-height: 1.6;">
        أحسنت! لقد أجبت على جميع الأسئلة (<strong>${total}</strong> من <strong>${total}</strong>).<br>
        هل أنت متأكد من رغبتك في إنهاء المحاولة وتسليم الإجابات الآن؟
      </p>
      <div class="modal-footer" style="justify-content: center; gap: 12px; margin-top: 24px;">
        <button type="button" class="btn btn-secondary" onclick="closeSubmitConfirmModal()">
          مراجعة الإجابات
        </button>
        <button type="button" class="btn btn-primary" onclick="closeSubmitConfirmModal(); submitQuiz();">
          نعم، تسليم الاختبار
        </button>
      </div>
    `;
  }

  modal.innerHTML = `<div class="glass modal-content" style="max-width: 440px; text-align: center;">${modalBody}</div>`;
  document.body.appendChild(modal);
}

function closeSubmitConfirmModal() {
  const el = document.getElementById('submitConfirmModal');
  if (el) el.remove();
}

// ==========================================
// SUBMIT QUIZ
// ==========================================
function _scoreColor(score, max) {
  if (!max) return 'var(--primary)';
  const p = score / max;
  return p >= 0.7 ? 'var(--success)' : p >= 0.5 ? 'var(--warning)' : 'var(--danger)';
}

async function submitQuiz() {
  const quiz = state.currentQuiz;

  // Clear in-progress saved state for this quiz once submitted
  clearSavedQuizProgress(quiz.quizId);

  // Stop timer
  if (quiz.timerInterval) { clearInterval(quiz.timerInterval); quiz.timerInterval = null; }

  // Ensure current question answer is saved
  if (!quiz.isReviewMode) {
    saveCurrentAnswer(false);
  }

  // Normalize any unanswered (null) slots so every question has a structured answer object
  quiz.answers = quiz.questions.map((q, i) => {
    const existing = quiz.answers[i];
    if (existing && typeof existing === 'object') return existing;
    return {
      question_id: q.question_id,
      type: q.type,
      answer: q.type === 'matching' ? [] : '',
      isCorrect: q.type === 'essay' ? null : false,
      points: 0
    };
  });

  // Calculate separate scores for Non-Essay (Objective) vs Essay questions
  let objectiveScore = 0;
  let objectiveMaxScore = 0;
  let objectiveCount = 0;
  let answeredObjectiveCount = 0;
  let essayMaxScore = 0;
  let essayCount = 0;
  let answeredEssayCount = 0;

  quiz.questions.forEach((q, i) => {
    const pts = Number(q.points) || 1;
    const a = quiz.answers[i];
    if (q.type === 'essay') {
      essayCount++;
      essayMaxScore += pts;
      if (a && a.answer !== null && a.answer !== undefined && String(a.answer).trim() !== '') {
        answeredEssayCount++;
      }
    } else {
      objectiveCount++;
      objectiveMaxScore += pts;
      const isObjAnswered = q.type === 'matching'
        ? (Array.isArray(a?.answer) && a.answer.length > 0)
        : (a && a.answer !== '' && a.answer !== null && a.answer !== undefined && !isNaN(Number(a.answer)));
      if (isObjAnswered) {
        answeredObjectiveCount++;
      }
      if (a && a.isCorrect) {
        objectiveScore += pts;
      }
    }
  });

  quiz.score = objectiveScore;
  const isAdminUser = String(state.user?.role || '').toLowerCase() === 'admin';
  const hasEssay = essayCount > 0;
  const hasObjective = objectiveCount > 0;
  const allObjectiveAnswered = hasObjective && answeredObjectiveCount === objectiveCount;
  const objColor = _scoreColor(objectiveScore, objectiveMaxScore);
  const objPct = objectiveMaxScore > 0 ? Math.round((objectiveScore / objectiveMaxScore) * 100) : 0;

  // ─── Build answer review ──────────────────────────────────────────────────
  let reviewHtml = '';
  quiz.questions.forEach((q, i) => {
    const ans = quiz.answers[i];
    const isEssay = q.type === 'essay';
    const isCorrect = ans?.isCorrect;
    const hasEssayAns = isEssay && ans && ans.answer !== null && ans.answer !== undefined && String(ans.answer).trim() !== '';

    let canRevealExplanation = false;
    let rgb = '100,116,139';
    let sColor = 'var(--text-muted)';
    let statusIcon = ICONS.fileText || ICONS.clock;
    let statusText = 'لم تتم الإجابة';
    let questionReviewBodyHtml = '';

    if (q.type === 'mcq' || q.type === 'true_false') {
      const optsList = q.type === 'true_false'
        ? (Array.isArray(q.options) && q.options.length ? q.options : ['صح', 'خطأ'])
        : (Array.isArray(q.options) ? q.options : []);

      const hasStudentChoice = ans && ans.answer !== '' && ans.answer !== null && ans.answer !== undefined && !isNaN(Number(ans.answer));
      const studentIdx = hasStudentChoice ? Number(ans.answer) : -1;
      const correctIdx = (q.correct_answer !== '' && q.correct_answer !== null && q.correct_answer !== undefined && !isNaN(Number(q.correct_answer)))
        ? Number(q.correct_answer)
        : -1;
      const canReveal = isAdminUser || hasStudentChoice;
      canRevealExplanation = canReveal;

      if (canReveal) {
        rgb = isCorrect ? '16,185,129' : '239,68,68';
        sColor = isCorrect ? 'var(--success)' : 'var(--danger)';
        statusIcon = isCorrect ? ICONS.checkCircle : ICONS.alert;
        statusText = hasStudentChoice
          ? (isCorrect ? 'إجابة صحيحة ✓' : 'إجابة خاطئة ✗')
          : 'معاينة الأدمن (لم يُحل)';
      }

      questionReviewBodyHtml = `
        ${!hasStudentChoice ? `
          <div style="margin-bottom:8px; padding:6px 12px; border-radius:8px; background:${isAdminUser ? 'rgba(99,102,241,0.08)' : 'rgba(100,116,139,0.1)'}; color:${isAdminUser ? 'var(--primary)' : 'var(--text-muted)'}; font-size:0.82rem; font-weight:700; display:inline-block;">
            ${isAdminUser ? '👁️ وضع الأدمن: لم يتم اختيار إجابة (الإجابة الصحيحة موضحة بالأسفل)' : '🔒 لم يتم الإجابة على هذا السؤال — يظهر السؤال بدون تصحيح'}
          </div>
        ` : ''}
        <div style="display:flex; flex-direction:column; gap:8px; margin-top:4px;">
          ${optsList.map((optText, optIdx) => {
            const isCorrectOpt = canReveal && optIdx === correctIdx;
            const isStudentOpt = hasStudentChoice && optIdx === studentIdx;

            let optBg = 'rgba(0,0,0,0.02)';
            let optBorder = '1.5px solid var(--border)';
            let optTextColor = 'var(--text-primary)';
            let badgeHtml = '';

            if (isCorrectOpt && isStudentOpt) {
              optBg = 'rgba(16, 185, 129, 0.12)';
              optBorder = '2px solid #10b981';
              optTextColor = '#065f46';
              badgeHtml = `<span style="background:#10b981; color:#fff; padding:2px 10px; border-radius:999px; font-size:0.75rem; font-weight:800; white-space:nowrap;">✓ إجابتك الصحيحة</span>`;
            } else if (isCorrectOpt) {
              optBg = 'rgba(16, 185, 129, 0.1)';
              optBorder = '2px solid #10b981';
              optTextColor = '#065f46';
              badgeHtml = `<span style="background:rgba(16,185,129,0.2); color:#047857; border:1px solid rgba(16,185,129,0.4); padding:2px 10px; border-radius:999px; font-size:0.75rem; font-weight:800; white-space:nowrap;">✓ الإجابة الصحيحة</span>`;
            } else if (isStudentOpt) {
              optBg = 'rgba(239, 68, 68, 0.1)';
              optBorder = '2px solid #ef4444';
              optTextColor = '#991b1b';
              badgeHtml = `<span style="background:#ef4444; color:#fff; padding:2px 10px; border-radius:999px; font-size:0.75rem; font-weight:800; white-space:nowrap;">✗ اختيارك الخاطئ</span>`;
            }

            return `
              <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; padding:10px 14px; border-radius:10px; background:${optBg}; border:${optBorder}; color:${optTextColor}; font-weight:${(isCorrectOpt || isStudentOpt) ? '700' : '500'};">
                <div style="display:flex; align-items:center; gap:10px; line-height:1.5;">
                  <span style="width:24px; height:24px; border-radius:50%; background:${isCorrectOpt ? '#10b981' : isStudentOpt ? '#ef4444' : 'rgba(0,0,0,0.07)'}; color:${(isCorrectOpt || isStudentOpt) ? '#fff' : 'var(--text-muted)'}; display:inline-flex; align-items:center; justify-content:center; font-size:0.78rem; font-weight:800; flex-shrink:0;">
                    ${optIdx + 1}
                  </span>
                  <span>${optText}</span>
                </div>
                ${badgeHtml}
              </div>
            `;
          }).join('')}
        </div>
      `;
    } else if (isEssay) {
      const canRevealEssay = isAdminUser || hasEssayAns || allObjectiveAnswered;
      const studentEssayText = hasEssayAns ? ans.answer : '(لم يكتب الطالب إجابة)';
      const rawModelAns = (q.correct_answer !== null && q.correct_answer !== undefined && String(q.correct_answer).trim() !== '' && String(q.correct_answer).trim() !== 'null')
        ? String(q.correct_answer).trim()
        : '';
      const rawExp = (q.explanation !== null && q.explanation !== undefined && String(q.explanation).trim() !== '')
        ? String(q.explanation).trim()
        : '';

      if (canRevealEssay) {
        rgb = '245,158,11';
        sColor = '#d97706';
        statusIcon = ICONS.fileText || ICONS.clock;
        statusText = hasEssayAns
          ? 'مقالي — بانتظار التقييم'
          : (isAdminUser ? 'مقالي — معاينة الأدمن' : 'مقالي — لم يُحل (مراجعة الإجابة)');
      } else {
        statusText = 'مقالي — لم تتم الإجابة';
      }

      if (canRevealEssay) {
        questionReviewBodyHtml = `
          <div style="padding:10px 14px; border-radius:10px; background:rgba(0,0,0,0.025); border:1px solid var(--border); margin-bottom:8px;">
            <span style="color:var(--text-muted); font-size:0.82rem; font-weight:700; display:block; margin-bottom:4px;">إجابتك:</span>
            <div style="font-size:0.9rem; color:${hasEssayAns ? 'var(--text-primary)' : 'var(--text-muted)'}; font-style:${hasEssayAns ? 'normal' : 'italic'}; white-space:pre-line;">${studentEssayText}</div>
          </div>
          ${(rawModelAns || rawExp) ? `
            <div style="padding:12px 16px; border-radius:10px; background:rgba(16, 185, 129, 0.08); border:1.5px solid rgba(16, 185, 129, 0.35); border-right:4px solid #10b981; line-height:1.7;">
              ${rawModelAns ? `
                <div style="margin-bottom:${(rawExp && rawExp !== rawModelAns) ? '8px' : '0'};">
                  <strong style="color:#047857; font-size:0.9rem; display:block; margin-bottom:4px;">✅ الإجابة النموذجية للسؤال المقالي:</strong>
                  <div style="color:var(--text-primary); font-size:0.92rem; white-space:pre-line;">${rawModelAns}</div>
                </div>
              ` : ''}
              ${(rawExp && rawExp !== rawModelAns) ? `
                <div>
                  <strong style="color:#047857; font-size:0.9rem; display:block; margin-bottom:4px;">${rawModelAns ? '💡 التعليل والشرح:' : '✅ الإجابة النموذجية والتعليل:'}</strong>
                  <div style="color:var(--text-primary); font-size:0.92rem; white-space:pre-line;">${rawExp}</div>
                </div>
              ` : ''}
            </div>
          ` : `
            <div style="padding:10px 14px; border-radius:10px; background:rgba(245, 158, 11, 0.08); border:1px solid rgba(245, 158, 11, 0.25); color:#b45309; font-size:0.84rem;">
              💡 هذا سؤال مقالي يتمتّع بإجابة مفتوحة تراجع مع المعلم.
            </div>
          `}
        `;
      } else {
        questionReviewBodyHtml = `
          <div style="padding:10px 14px; border-radius:10px; background:rgba(100,116,139,0.08); border:1px solid var(--border); color:var(--text-muted); font-size:0.84rem; font-weight:600;">
            🔒 لم يتم الإجابة على هذا السؤال — أجب عن أسئلة الاختبار أولاً لتظهر الإجابة النموذجية.
          </div>
        `;
      }
    } else if (q.type === 'matching') {
      const pairs = Array.isArray(q.options) ? q.options : [];
      const answeredPairs = Array.isArray(ans?.answer)
        ? ans.answer.filter(m => m && m.right !== undefined && m.right !== null && !isNaN(Number(m.right)))
        : [];
      const hasAnyMatch = answeredPairs.length > 0;
      const hasAllMatches = pairs.length > 0 && answeredPairs.length === pairs.length;
      const canRevealAll = isAdminUser || hasAllMatches;
      canRevealExplanation = canRevealAll;

      if (isAdminUser || hasAnyMatch) {
        rgb = isCorrect ? '16,185,129' : '239,68,68';
        sColor = isCorrect ? 'var(--success)' : 'var(--danger)';
        statusIcon = isCorrect ? ICONS.checkCircle : ICONS.alert;
        statusText = hasAnyMatch
          ? (isCorrect ? 'إجابة صحيحة ✓' : (hasAllMatches ? 'إجابة خاطئة ✗' : 'إجابة غير مكتملة'))
          : 'معاينة الأدمن (لم يُحل)';
      }

      if (!isAdminUser && !hasAnyMatch) {
        const shuffledRightIndices = _getShuffledMatchingIndices(q);
        questionReviewBodyHtml = `
          <div style="margin-bottom:8px; padding:6px 12px; border-radius:8px; background:rgba(100,116,139,0.1); color:var(--text-muted); font-size:0.82rem; font-weight:700; display:inline-block;">
            🔒 لم يتم الإجابة على هذا السؤال — يظهر السؤال بدون تصحيح
          </div>
          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:10px; margin-top:4px;">
            <div style="padding:10px 12px; border-radius:10px; background:rgba(0,0,0,0.02); border:1px solid var(--border);">
              <div style="font-size:0.78rem; font-weight:800; color:var(--text-muted); margin-bottom:6px;">العناصر:</div>
              ${pairs.map((pair, pIdx) => `
                <div style="padding:6px 8px; border-bottom:${pIdx < pairs.length - 1 ? '1px solid var(--border)' : 'none'}; font-size:0.86rem; font-weight:600;">
                  ${pIdx + 1}. ${typeof pair === 'object' ? pair.left : pair}
                </div>
              `).join('')}
            </div>
            <div style="padding:10px 12px; border-radius:10px; background:rgba(0,0,0,0.02); border:1px solid var(--border);">
              <div style="font-size:0.78rem; font-weight:800; color:var(--text-muted); margin-bottom:6px;">الاختيارات المتاحة:</div>
              ${shuffledRightIndices.map((origIdx, rIdx) => {
                const pair = pairs[origIdx];
                return `
                  <div style="padding:6px 8px; border-bottom:${rIdx < shuffledRightIndices.length - 1 ? '1px solid var(--border)' : 'none'}; font-size:0.86rem;">
                    • ${typeof pair === 'object' ? pair.right : pair}
                  </div>
                `;
              }).join('')}
            </div>
          </div>
        `;
      } else {
        questionReviewBodyHtml = `
          <div style="display:flex; flex-direction:column; gap:6px; margin-top:4px;">
            ${pairs.map((pair, pIdx) => {
              const leftText = typeof pair === 'object' ? pair.left : pair;
              const correctRightText = typeof pair === 'object' ? pair.right : pair;
              const userMatchIdx = Array.isArray(ans?.answer) ? ans.answer.find(m => m.left === pIdx)?.right : undefined;
              const hasPairChoice = userMatchIdx !== undefined && userMatchIdx !== null && !isNaN(Number(userMatchIdx)) && pairs[userMatchIdx] !== undefined;
              const userRightText = hasPairChoice
                ? (typeof pairs[userMatchIdx] === 'object' ? pairs[userMatchIdx].right : pairs[userMatchIdx])
                : 'لم يتم الاختيار';
              const matchOk = hasPairChoice && _isMatchingPairCorrect(pairs, pIdx, userMatchIdx);
              const canRevealPair = isAdminUser || hasPairChoice;

              if (!canRevealPair) {
                return `
                  <div style="padding:8px 12px; border-radius:8px; background:rgba(100,116,139,0.06); border:1px solid var(--border); font-size:0.86rem; color:var(--text-muted);">
                    <strong style="color:var(--text-primary);">${leftText}</strong> ←
                    <span>لم يتم الاختيار (الإجابة مخفية)</span>
                  </div>
                `;
              }

              return `
                <div style="padding:8px 12px; border-radius:8px; background:${matchOk ? 'rgba(16,185,129,0.08)' : 'rgba(239,68,68,0.08)'}; border:1px solid ${matchOk ? 'rgba(16,185,129,0.3)' : 'rgba(239,68,68,0.3)'}; font-size:0.86rem;">
                  <strong>${leftText}</strong> ←
                  <span style="color:${matchOk ? '#059669' : '#dc2626'}; font-weight:700;">إجابتك: ${userRightText}</span>
                  ${!matchOk ? ` | <span style="color:#059669; font-weight:700;">الصحيح: ${correctRightText}</span>` : ' ✓'}
                </div>
              `;
            }).join('')}
          </div>
        `;
      }
    }

    reviewHtml += `
      <div style="border:2px solid rgba(${rgb},0.38); background:rgba(${rgb},0.03);
                  border-radius:14px; padding:18px; margin-bottom:14px;">
        <div style="display:flex; justify-content:space-between; align-items:flex-start;
                    gap:10px; margin-bottom:12px; flex-wrap:wrap;">
          <div style="font-weight:700; font-size:0.98rem; flex:1; line-height:1.55;">
            <span style="color:var(--primary);">${i + 1}.</span> ${q.question_text}
            <span style="font-size:0.78rem; color:var(--text-muted); font-weight:600; margin-right:6px;">(${q.points || 1} ${Number(q.points || 1) === 1 ? 'درجة' : 'درجات'})</span>
          </div>
          <div style="color:${sColor}; white-space:nowrap; font-size:0.8rem; font-weight:700;
                      display:flex; align-items:center; gap:4px; padding:4px 10px; border-radius:8px; background:rgba(${rgb},0.1); flex-shrink:0;">
            ${statusIcon} ${statusText}
          </div>
        </div>

        <div style="font-size:0.88rem; display:flex; flex-direction:column; gap:8px;">
          ${questionReviewBodyHtml}

          ${q.explanation && !isEssay && canRevealExplanation ? `
            <div style="margin-top:6px; padding:10px 14px;
                        background:rgba(99,102,241,0.07);
                        border-right:3px solid var(--primary);
                        border-radius:8px;
                        font-size:0.86rem; line-height:1.65; color:var(--text-primary);">
              💡 <strong style="color:var(--primary);">التعليل:</strong> ${q.explanation}
            </div>` : ''}
        </div>
      </div>`;
  });

  // ─── Build separate score cards for Objective vs Essay ─────────────────────
  let scoreBreakdownHtml = '';
  const canShowUnansweredEssays = isAdminUser || allObjectiveAnswered;
  if (hasObjective && hasEssay) {
    scoreBreakdownHtml = `
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:16px; margin:18px 0 8px; text-align:center;">
        <!-- Objective Questions Score Card -->
        <div style="padding:18px 16px; border-radius:14px; background:rgba(16, 185, 129, 0.06); border:2px solid rgba(16, 185, 129, 0.28);">
          <div style="font-size:0.88rem; font-weight:800; color:#047857; margin-bottom:6px;">
            ✅ درجة الأسئلة الموضوعية (الاختياري وصح/خطأ)
          </div>
          <div style="font-size:2.4rem; font-weight:900; color:${objColor}; line-height:1.1; font-variant-numeric:tabular-nums;">
            ${objectiveScore}<span style="font-size:1.25rem; font-weight:600; color:var(--text-muted);"> / ${objectiveMaxScore}</span>
          </div>
          <div style="font-size:0.95rem; font-weight:800; color:${objColor}; margin-top:4px;">
            النسبة: ${objPct}%
          </div>
          <div style="font-size:0.78rem; color:var(--text-muted); margin-top:4px;">
            تم حل ${answeredObjectiveCount} من ${objectiveCount} ${objectiveCount === 1 ? 'سؤال' : 'أسئلة'} موضوعية
          </div>
        </div>

        <!-- Essay Questions Score Card -->
        <div style="padding:18px 16px; border-radius:14px; background:rgba(245, 158, 11, 0.06); border:2px solid rgba(245, 158, 11, 0.28);">
          <div style="font-size:0.88rem; font-weight:800; color:#b45309; margin-bottom:6px;">
            📝 درجة الأسئلة المقالية (منفصلة)
          </div>
          <div style="font-size:1.85rem; font-weight:900; color:#d97706; line-height:1.2; margin:6px 0; font-variant-numeric:tabular-nums;">
            ${answeredEssayCount > 0 ? 'بانتظار التقييم' : 'لم تُحل بالاختبار'}
            <span style="font-size:1.1rem; font-weight:600; color:var(--text-muted); display:block; margin-top:2px;">من ${essayMaxScore} درجة</span>
          </div>
          <div style="font-size:0.78rem; color:var(--text-muted); margin-top:4px;">
            ${answeredEssayCount > 0
              ? `أجبت على ${answeredEssayCount} من ${essayCount} أسئلة مقالية`
              : (canShowUnansweredEssays
                ? `عددها ${essayCount} أسئلة — إجاباتها النموذجية موضحة بالأسفل 👇`
                : `عددها ${essayCount} أسئلة — أكمل حل الاختبار لتظهر إجاباتها النموذجية`)}
          </div>
        </div>
      </div>
    `;
  } else if (hasObjective) {
    scoreBreakdownHtml = `
      <div style="font-size:2.8rem; font-weight:900; color:${objColor}; margin:12px 0; line-height:1.1; font-variant-numeric:tabular-nums;">
        ${objectiveScore}<span style="font-size:1.3rem; font-weight:500; color:var(--text-muted);"> / ${objectiveMaxScore}</span>
      </div>
      <div style="font-size:1rem; font-weight:700; color:${objColor};">${objPct}%</div>
      <div style="font-size:0.82rem; color:var(--text-muted); margin-top:4px;">تم حل ${answeredObjectiveCount} من ${objectiveCount} أسئلة</div>
    `;
  } else {
    scoreBreakdownHtml = `
      <div style="padding:16px; border-radius:12px; background:rgba(245,158,11,0.08); border:1px solid rgba(245,158,11,0.25); margin-top:12px;">
        <div style="font-size:1.3rem; font-weight:800; color:#d97706;">أسئلة مقالية (${essayMaxScore} درجات)</div>
        <p style="color:var(--text-muted); font-size:0.9rem; margin-top:4px;">${(isAdminUser || answeredEssayCount > 0) ? 'يمكنك مراجعة الإجابات النموذجية للأسئلة التي أجبت عنها بالأسفل.' : 'أجب عن الأسئلة أولاً لتظهر الإجابات النموذجية.'}</p>
      </div>
    `;
  }

  // ─── Results screen ───────────────────────────────────────────────────────
  $('quizContent').innerHTML = `
    <div class="glass question-card">
      <div style="text-align:center; padding:20px 0 24px; border-bottom:2px solid var(--border); margin-bottom:24px;">
        <div style="font-size:3rem; margin-bottom:10px;">
          ${objPct >= 70 ? '🎉' : objPct >= 50 ? '📊' : '📝'}
        </div>
        <h2 style="margin-bottom:6px;">${quiz.isReviewMode ? 'اكتملت المراجعة!' : 'تم تسليم الاختبار!'}</h2>
        ${scoreBreakdownHtml}
      </div>

      <h3 style="margin-bottom:16px; font-size:1.05rem;">📋 مراجعة الأسئلة والاختيارات ${isAdminUser ? 'والإجابات النموذجية (وضع الأدمن)' : '(التصحيح يظهر فقط للأسئلة التي قمت بحلها)'}</h3>
      ${reviewHtml}

      <button class="btn btn-primary w-full" style="margin-top:8px;" onclick="navigateTo('dashboard')">
        العودة للوحة التحكم
      </button>
    </div>`;

  // Save to backend ONLY in Exam Mode and ONLY for students
  if (!MOCK_MODE && !quiz.isReviewMode) {
    if (state.user.role === 'student') {
      try {
        await API.post('submitQuiz', {
          username: state.user.username,
          quiz_id:  quiz.quizId,
          material_id: quiz.materialId,
          answers:  quiz.answers,
          score:    objectiveScore,
          max_score: objectiveMaxScore > 0 && answeredEssayCount === 0 ? objectiveMaxScore : quiz.maxScore,
          objective_score: objectiveScore,
          objective_max_score: objectiveMaxScore,
          essay_max_score: essayMaxScore,
          answered_essay_count: answeredEssayCount
        });

        // Auto-mark the quiz material as completed in student's progress record
        if (quiz.materialId && typeof markComplete === 'function') {
          markComplete(quiz.materialId);
        }

        const matObj = (state.allMaterials || []).find(m => String(m.material_id) === String(quiz.materialId));
        const quizTitle = matObj?.title || state.quizzes[quiz.materialId]?.title || 'اختبار';
        if (typeof logStudentActivity === 'function') {
          logStudentActivity(
            'quiz_submit',
            `تسليم ${quizTitle}`,
            hasObjective
              ? `درجة الموضوعي: ${objectiveScore}/${objectiveMaxScore} (${objPct}%)${hasEssay ? ` | المقالي: من ${essayMaxScore}` : ''}`
              : `تم تسليم الاختبار`,
            'متصل في الصفحة الرئيسية'
          );
        }
      } catch (err) {
        console.error('Error submitting quiz:', err);
      }
    } else {
      setTimeout(() => showToast('أنت لست طالباً - لم يتم حفظ السجل', 'warning'), 1000);
    }
  }

  if (objPct >= 50 || !hasEssay) createConfetti();
  showToast(quiz.isReviewMode ? 'اكتملت المراجعة!' : 'تم تسليم الاختبار بنجاح!', 'success');
}
