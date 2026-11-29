import { PDFDocument, StandardFonts } from 'pdf-lib';

export async function createTestPdfBuffer(
  pageCount: number,
  prefix = 'NEET PG Medical Notes'
): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pageCount; i++) {
    const page = doc.addPage([595, 842]);
    page.drawText(`${prefix} - Page ${i}`, { x: 50, y: 780, size: 16, font });
    page.drawText(
      `Fact ${i}: Acute vestibular neuritis spares hearing. Drug of choice for PSVT is IV Adenosine.`,
      { x: 50, y: 740, size: 11, font }
    );
  }
  const bytes = await doc.save();
  return Buffer.from(bytes);
}

export function createBatchExtractResponse(pages: number[], sourceFile = 'test.pdf') {
  const pageTag = pages.length === 1 ? `p. ${pages[0]}` : `p. ${pages[0]}`;
  return {
    title: 'Mocked Renal & Cardio Deck',
    subject: 'Internal Medicine',
    summary: 'Mocked deterministic summary for automated E2E testing.',
    keyTopics: ['Nephrotic Syndrome', 'Arrhythmias'],
    flashcards: pages.map((p) => ({
      id: `mock_fc_${sourceFile}_${p}`,
      format: p % 2 === 1 ? 'clinical_vignette' : 'exam_one_liner',
      topic: p % 2 === 1 ? 'Nephrotic Syndrome' : 'Arrhythmias',
      front: `Mock flashcard prompt for ${sourceFile} page ${p}`,
      back: `Mock answer for page ${p}`,
      clinicalPearl: `Mock clinical pearl for page ${p}`,
      confidence: 'unseen',
      starred: false,
      sourceFile,
      pageNumber: `p. ${p}`,
    })),
    qaItems: pages.map((p) => ({
      id: `mock_qa_${sourceFile}_${p}`,
      format: p % 2 === 1 ? 'clinical_vignette' : 'exam_one_liner',
      topic: p % 2 === 1 ? 'Nephrotic Syndrome' : 'Arrhythmias',
      question: `Mock QA question for ${sourceFile} page ${p}`,
      answer: `Mock QA answer for page ${p}`,
      highYieldClue: `Mock clue for ${pageTag}`,
      revised: false,
      starred: false,
      sourceFile,
      pageNumber: `p. ${p}`,
    })),
    mcqs: pages.map((p) => ({
      id: `mock_mcq_${sourceFile}_${p}`,
      format: p % 2 === 1 ? 'clinical_vignette' : 'exam_one_liner',
      topic: p % 2 === 1 ? 'Nephrotic Syndrome' : 'Arrhythmias',
      stem: `Mock MCQ stem for ${sourceFile} page ${p}`,
      options: ['Option Alpha', 'Option Beta', 'Option Gamma', 'Option Delta'],
      correctIndex: 1,
      explanation: `Option Beta is correct for page ${p}.`,
      distractorNotes: 'Other options are incorrect distractors.',
      starred: false,
      sourceFile,
      pageNumber: `p. ${p}`,
    })),
    topicRecalls: [
      {
        id: `mock_tr_${sourceFile}_${pages[0] ?? 1}`,
        topic: pages[0] % 2 === 1 ? 'Nephrotic Syndrome' : 'Arrhythmias',
        locationOrContext: 'Glomerular filtration barrier / cardiac conduction',
        keyFacts: ['Proteinuria > 3.5 g/day', 'Hypoalbuminemia and edema'],
        mechanismOrFunction: 'Loss of podocyte charge/size selectivity',
        keywords: ['Proteinuria', 'Oval fat bodies'],
        relatedKeywords: ['Minimal change disease', 'FSGS'],
        pageNumber: `p. ${pages[0] ?? 1}`,
      },
    ],
    modelLabel: 'Mock Gemini Test Model',
  };
}

export function createAnkiExtractResponse(deckName = 'Mock Anki Deck') {
  return {
    deckName,
    modelLabel: 'Mock Gemini Anki Model',
    cards: [
      {
        id: 'anki_mock_1',
        noteType: 'Basic',
        deckName,
        front: 'Condition with acute vertigo, nausea, no hearing loss after viral infection',
        back: 'Acute vestibular neuritis; post-viral vestibular nerve inflammation; spares hearing',
        tags: 'ENT',
        cardStyle: 'one_word',
      },
      {
        id: 'anki_mock_2',
        noteType: 'Basic',
        deckName,
        front: 'Acute vestibular neuritis spares ______ function, distinguishing it from labyrinthitis',
        back: 'Auditory (cochlear); localize lesion to vestibular division of CN VIII',
        tags: 'ENT',
        cardStyle: 'fill_blank',
      },
      {
        id: 'anki_mock_3',
        noteType: 'Basic',
        deckName,
        front: 'Clinical approach to acute post-viral vertigo without hearing loss',
        back: 'Suspect vestibular neuritis; verify normal hearing; perform HINTS exam to rule out central stroke',
        tags: 'ENT',
        cardStyle: 'descriptive',
      },
    ],
    topicRecalls: [
      {
        id: 'tr_anki_1',
        topic: 'Vestibulocochlear Nerve (CN VIII)',
        locationOrContext: 'Internal acoustic meatus; cerebellopontine angle',
        keyFacts: ['Vestibular division mediates balance', 'Cochlear division mediates hearing'],
        mechanismOrFunction: 'Transmits hair cell signals from inner ear to brainstem nuclei',
        keywords: ['Vertigo', 'Nystagmus', 'HINTS exam'],
        relatedKeywords: ['Vestibular neuritis', 'Labyrinthitis', 'Acoustic neuroma'],
        pageNumber: 'p. 1',
      },
    ],
  };
}
