// Package templates holds built-in fallback articles and questions used when
// the model is unavailable or its output fails validation. Every template is
// deterministic content with server-side answers and satisfies the level word
// count budgets (A2 60-100 words, B1 100-160 words).
package templates

import "linuxwebtool.local/daily-english/internal/model"

// Entry is one built-in article plus its questions and private answers.
type Entry struct {
	Topic     string
	Level     string
	Title     string
	Passage   []string
	Vocab     []model.VocabItem
	Questions []model.Question
	Answers   map[string]model.PrivateAnswer
}

func intp(i int) *int { return &i }

// All returns the template catalogue (4 per level).
func All() []Entry {
	return []Entry{
		a2Morning(), a2Library(), a2Market(), a2Weekend(),
		b1RemoteWork(), b1CityParks(), b1RepairCafe(), b1Sleep(),
	}
}

// ForLevel returns templates matching the level.
func ForLevel(level string) []Entry {
	var out []Entry
	for _, e := range All() {
		if e.Level == level {
			out = append(out, e)
		}
	}
	return out
}

func a2Morning() Entry {
	title := "A Simple Morning"
	paras := []string{
		"Amy gets up at six every morning. She opens the window and drinks a glass of water. Then she makes a simple breakfast: bread, an egg and some milk.",
		"At seven, Amy walks to the bus stop near her home. The bus is often full, so she leaves early. She likes to look out of the window and watch the streets.",
		"She starts work at eight. At noon she eats lunch with a friend. After work, she goes home and cooks dinner for her family.",
	}
	qs := []model.Question{
		{ID: "q1", Type: model.TypeListeningMCQ, Text: "When does Amy get up every morning?", Options: []model.Option{{ID: "A", Text: "At five."}, {ID: "B", Text: "At six."}, {ID: "C", Text: "At seven."}, {ID: "D", Text: "At eight."}}},
		{ID: "q2", Type: model.TypeListeningMCQ, Text: "What does Amy drink after she opens the window?", Options: []model.Option{{ID: "A", Text: "Some tea."}, {ID: "B", Text: "Some juice."}, {ID: "C", Text: "A glass of water."}, {ID: "D", Text: "A cup of coffee."}}},
		{ID: "q3", Type: model.TypeCloze, Text: "Amy gets up ____ six every morning.", Blanks: []model.ClozeBlank{{ID: "b1", Hint: "a"}}, Bank: []string{"at", "on", "with", "for"}},
		{ID: "q4", Type: model.TypeCloze, Text: "She likes to look ____ of the window and watch the streets.", Blanks: []model.ClozeBlank{{ID: "b1", Hint: "o"}}, Bank: []string{"out", "up", "into", "over"}},
		{ID: "q5", Type: model.TypeReadingMCQ, Text: "Why does Amy leave home early?", Options: []model.Option{{ID: "A", Text: "Because she likes to walk slowly."}, {ID: "B", Text: "Because the bus is often full."}, {ID: "C", Text: "Because her work starts at six."}, {ID: "D", Text: "Because she eats breakfast at the stop."}}},
		{ID: "q6", Type: model.TypeReadingMCQ, Text: "Who does Amy cook dinner for?", Options: []model.Option{{ID: "A", Text: "Her family."}, {ID: "B", Text: "Her friend."}, {ID: "C", Text: "Her boss."}, {ID: "D", Text: "Her teacher."}}},
		{ID: "q7", Type: model.TypeReadingShort, Text: "How does Amy go to the bus stop? Answer in a few words."},
		{ID: "q8", Type: model.TypeReadingShort, Text: "What does Amy eat for breakfast? List the food in English."},
	}
	ans := map[string]model.PrivateAnswer{
		"q1": {QID: "q1", Type: model.TypeListeningMCQ, AnswerIndex: intp(1), Explain: "原文第一句：Amy gets up at six every morning."},
		"q2": {QID: "q2", Type: model.TypeListeningMCQ, AnswerIndex: intp(2), Explain: "原文：She opens the window and drinks a glass of water."},
		"q3": {QID: "q3", Type: model.TypeCloze, Blanks: []model.PrivateBlank{{ID: "b1", Answer: "at", Accept: []string{"at"}}}, Explain: "在具体时刻前用介词 at。"},
		"q4": {QID: "q4", Type: model.TypeCloze, Blanks: []model.PrivateBlank{{ID: "b1", Answer: "out", Accept: []string{"out"}}}, Explain: "固定搭配 look out of the window（向窗外看）。"},
		"q5": {QID: "q5", Type: model.TypeReadingMCQ, AnswerIndex: intp(1), Explain: "原文：The bus is often full, so she leaves early."},
		"q6": {QID: "q6", Type: model.TypeReadingMCQ, AnswerIndex: intp(0), Explain: "原文：she goes home and cooks dinner for her family."},
		"q7": {QID: "q7", Type: model.TypeReadingShort, Keywords: []string{"walk", "walks", "on foot"}, MinKeywords: 1, MinLen: 2, MaxLen: 80, Explain: "原文：Amy walks to the bus stop near her home."},
		"q8": {QID: "q8", Type: model.TypeReadingShort, Keywords: []string{"bread", "egg", "milk"}, MinKeywords: 2, MinLen: 4, MaxLen: 100, Explain: "原文提到 bread, an egg and some milk。"},
	}
	vocab := []model.VocabItem{
		{Word: "breakfast", Lemma: "breakfast", Definition: "早餐"},
		{Word: "street", Lemma: "street", Definition: "街道"},
		{Word: "dinner", Lemma: "dinner", Definition: "晚餐"},
	}
	return Entry{Topic: "daily-life", Level: model.LevelA2, Title: title, Passage: paras, Vocab: vocab, Questions: qs, Answers: ans}
}

func a2Library() Entry {
	title := "The New Library"
	paras := []string{
		"Last week, a new library opened in our town. It is next to the park and has three floors. The rooms are bright and quiet.",
		"Students can borrow up to five books for two weeks. There is also a small room for children. Every Saturday, a teacher reads stories there.",
		"Tom visited the library on Sunday. He found a book about birds and read it for an hour. He says he will come back soon.",
	}
	qs := []model.Question{
		{ID: "q1", Type: model.TypeListeningMCQ, Text: "Where is the new library?", Options: []model.Option{{ID: "A", Text: "Next to the school."}, {ID: "B", Text: "Next to the park."}, {ID: "C", Text: "Behind the station."}, {ID: "D", Text: "Inside the hospital."}}},
		{ID: "q2", Type: model.TypeListeningMCQ, Text: "How many books can students borrow at one time?", Options: []model.Option{{ID: "A", Text: "Two."}, {ID: "B", Text: "Three."}, {ID: "C", Text: "Four."}, {ID: "D", Text: "Five."}}},
		{ID: "q3", Type: model.TypeCloze, Text: "The new library opened in our town ____ week.", Blanks: []model.ClozeBlank{{ID: "b1", Hint: "l"}}, Bank: []string{"last", "next", "first", "late"}},
		{ID: "q4", Type: model.TypeCloze, Text: "Students can ____ up to five books for two weeks.", Blanks: []model.ClozeBlank{{ID: "b1", Hint: "b"}}, Bank: []string{"borrow", "lend", "buy", "sell"}},
		{ID: "q5", Type: model.TypeReadingMCQ, Text: "What happens every Saturday?", Options: []model.Option{{ID: "A", Text: "A teacher reads stories for children."}, {ID: "B", Text: "The library closes early."}, {ID: "C", Text: "Tom cleans the rooms."}, {ID: "D", Text: "Students take a test."}}},
		{ID: "q6", Type: model.TypeReadingMCQ, Text: "What was Tom's book about?", Options: []model.Option{{ID: "A", Text: "Birds."}, {ID: "B", Text: "Cars."}, {ID: "C", Text: "Cooking."}, {ID: "D", Text: "Sports."}}},
		{ID: "q7", Type: model.TypeReadingShort, Text: "How many floors does the library have? Answer in one or two words."},
		{ID: "q8", Type: model.TypeReadingShort, Text: "How long did Tom read his book? Answer in a few words."},
	}
	ans := map[string]model.PrivateAnswer{
		"q1": {QID: "q1", Type: model.TypeListeningMCQ, AnswerIndex: intp(1), Explain: "原文：It is next to the park."},
		"q2": {QID: "q2", Type: model.TypeListeningMCQ, AnswerIndex: intp(3), Explain: "原文：borrow up to five books."},
		"q3": {QID: "q3", Type: model.TypeCloze, Blanks: []model.PrivateBlank{{ID: "b1", Answer: "last", Accept: []string{"last"}}}, Explain: "Last week 表示“上周”。"},
		"q4": {QID: "q4", Type: model.TypeCloze, Blanks: []model.PrivateBlank{{ID: "b1", Answer: "borrow", Accept: []string{"borrow"}}}, Explain: "borrow 表示从图书馆“借入”。"},
		"q5": {QID: "q5", Type: model.TypeReadingMCQ, AnswerIndex: intp(0), Explain: "原文：Every Saturday, a teacher reads stories there."},
		"q6": {QID: "q6", Type: model.TypeReadingMCQ, AnswerIndex: intp(0), Explain: "原文：He found a book about birds."},
		"q7": {QID: "q7", Type: model.TypeReadingShort, Keywords: []string{"three", "3"}, MinKeywords: 1, MinLen: 1, MaxLen: 40, Explain: "原文：has three floors."},
		"q8": {QID: "q8", Type: model.TypeReadingShort, Keywords: []string{"hour", "an hour", "1 hour", "one hour"}, MinKeywords: 1, MinLen: 2, MaxLen: 80, Explain: "原文：read it for an hour."},
	}
	vocab := []model.VocabItem{
		{Word: "borrow", Lemma: "borrow", Definition: "借入；借用"},
		{Word: "floor", Lemma: "floor", Definition: "楼层"},
		{Word: "quiet", Lemma: "quiet", Definition: "安静的"},
	}
	return Entry{Topic: "daily-life", Level: model.LevelA2, Title: title, Passage: paras, Vocab: vocab, Questions: qs, Answers: ans}
}

func a2Market() Entry {
	title := "At the Saturday Market"
	paras := []string{
		"Every Saturday, there is a market in the old square. Farmers bring fresh fruit and vegetables. Some people sell bread, cheese and honey.",
		"Lily goes there early with a big bag. She buys apples for her mother and tomatoes for dinner. The prices are not high.",
		"Her little brother likes the flower shop best. He always wants a yellow flower. Before they go home, they stop for a warm drink.",
	}
	qs := []model.Question{
		{ID: "q1", Type: model.TypeListeningMCQ, Text: "When is the market open?", Options: []model.Option{{ID: "A", Text: "Every Friday."}, {ID: "B", Text: "Every Saturday."}, {ID: "C", Text: "Every Sunday."}, {ID: "D", Text: "Every day."}}},
		{ID: "q2", Type: model.TypeListeningMCQ, Text: "What does Lily buy for her mother?", Options: []model.Option{{ID: "A", Text: "Apples."}, {ID: "B", Text: "Tomatoes."}, {ID: "C", Text: "Cheese."}, {ID: "D", Text: "Flowers."}}},
		{ID: "q3", Type: model.TypeCloze, Text: "There is a market in the old ____ every Saturday.", Blanks: []model.ClozeBlank{{ID: "b1", Hint: "s"}}, Bank: []string{"square", "street", "school", "station"}},
		{ID: "q4", Type: model.TypeCloze, Text: "The prices are not ____.", Blanks: []model.ClozeBlank{{ID: "b1", Hint: "h"}}, Bank: []string{"high", "fresh", "warm", "early"}},
		{ID: "q5", Type: model.TypeReadingMCQ, Text: "What does Lily's brother like best?", Options: []model.Option{{ID: "A", Text: "The bread shop."}, {ID: "B", Text: "The flower shop."}, {ID: "C", Text: "The cheese shop."}, {ID: "D", Text: "The coffee shop."}}},
		{ID: "q6", Type: model.TypeReadingMCQ, Text: "What do they do before going home?", Options: []model.Option{{ID: "A", Text: "They stop for a warm drink."}, {ID: "B", Text: "They buy more tomatoes."}, {ID: "C", Text: "They feed the birds."}, {ID: "D", Text: "They clean the square."}}},
		{ID: "q7", Type: model.TypeReadingShort, Text: "Who brings fresh fruit and vegetables to the market? Answer in one or two words."},
		{ID: "q8", Type: model.TypeReadingShort, Text: "What colour flower does the little brother want? Answer in one word."},
	}
	ans := map[string]model.PrivateAnswer{
		"q1": {QID: "q1", Type: model.TypeListeningMCQ, AnswerIndex: intp(1), Explain: "原文：Every Saturday, there is a market."},
		"q2": {QID: "q2", Type: model.TypeListeningMCQ, AnswerIndex: intp(0), Explain: "原文：She buys apples for her mother."},
		"q3": {QID: "q3", Type: model.TypeCloze, Blanks: []model.PrivateBlank{{ID: "b1", Answer: "square", Accept: []string{"square"}}}, Explain: "in the old square（在老广场上）。"},
		"q4": {QID: "q4", Type: model.TypeCloze, Blanks: []model.PrivateBlank{{ID: "b1", Answer: "high", Accept: []string{"high"}}}, Explain: "not high 表示“不高”。"},
		"q5": {QID: "q5", Type: model.TypeReadingMCQ, AnswerIndex: intp(1), Explain: "原文：Her little brother likes the flower shop best."},
		"q6": {QID: "q6", Type: model.TypeReadingMCQ, AnswerIndex: intp(0), Explain: "原文：Before they go home, they stop for a warm drink."},
		"q7": {QID: "q7", Type: model.TypeReadingShort, Keywords: []string{"farmer", "farmers", "local farmers"}, MinKeywords: 1, MinLen: 2, MaxLen: 60, Explain: "原文：Farmers bring fresh fruit and vegetables."},
		"q8": {QID: "q8", Type: model.TypeReadingShort, Keywords: []string{"yellow"}, MinKeywords: 1, MinLen: 3, MaxLen: 30, Explain: "原文：He always wants a yellow flower."},
	}
	vocab := []model.VocabItem{
		{Word: "market", Lemma: "market", Definition: "集市；市场"},
		{Word: "fresh", Lemma: "fresh", Definition: "新鲜的"},
		{Word: "square", Lemma: "square", Definition: "广场"},
	}
	return Entry{Topic: "daily-life", Level: model.LevelA2, Title: title, Passage: paras, Vocab: vocab, Questions: qs, Answers: ans}
}

func a2Weekend() Entry {
	title := "A Rainy Weekend"
	paras := []string{
		"On Saturday it rained all day. Ben could not play football outside, so he stayed at home. He helped his father clean the kitchen and then watched a film.",
		"On Sunday the sky was clear again. Ben rode his bike to the small lake near the village. He met two friends there and they had a picnic on the grass.",
		"Ben was tired when he got home, but he was very happy. He hopes next weekend will be sunny too.",
	}
	qs := []model.Question{
		{ID: "q1", Type: model.TypeListeningMCQ, Text: "What was the weather like on Saturday?", Options: []model.Option{{ID: "A", Text: "Sunny."}, {ID: "B", Text: "Windy."}, {ID: "C", Text: "Rainy."}, {ID: "D", Text: "Snowy."}}},
		{ID: "q2", Type: model.TypeListeningMCQ, Text: "Where did Ben go on Sunday?", Options: []model.Option{{ID: "A", Text: "To the small lake."}, {ID: "B", Text: "To the cinema."}, {ID: "C", Text: "To the library."}, {ID: "D", Text: "To the market."}}},
		{ID: "q3", Type: model.TypeCloze, Text: "He helped his father clean the ____.", Blanks: []model.ClozeBlank{{ID: "b1", Hint: "k"}}, Bank: []string{"kitchen", "garden", "bedroom", "garage"}},
		{ID: "q4", Type: model.TypeCloze, Text: "They had a picnic ____ the grass.", Blanks: []model.ClozeBlank{{ID: "b1", Hint: "o"}}, Bank: []string{"on", "in", "at", "with"}},
		{ID: "q5", Type: model.TypeReadingMCQ, Text: "Why did Ben stay at home on Saturday?", Options: []model.Option{{ID: "A", Text: "Because it rained all day."}, {ID: "B", Text: "Because he was ill."}, {ID: "C", Text: "Because he had no bike."}, {ID: "D", Text: "Because his father asked him to cook."}}},
		{ID: "q6", Type: model.TypeReadingMCQ, Text: "How did Ben feel when he got home on Sunday?", Options: []model.Option{{ID: "A", Text: "Tired and angry."}, {ID: "B", Text: "Tired but happy."}, {ID: "C", Text: "Bored and sad."}, {ID: "D", Text: "Hungry and cold."}}},
		{ID: "q7", Type: model.TypeReadingShort, Text: "How many friends did Ben meet at the lake? Answer in one word."},
		{ID: "q8", Type: model.TypeReadingShort, Text: "What does Ben hope for next weekend? Answer in a few words."},
	}
	ans := map[string]model.PrivateAnswer{
		"q1": {QID: "q1", Type: model.TypeListeningMCQ, AnswerIndex: intp(2), Explain: "原文：On Saturday it rained all day."},
		"q2": {QID: "q2", Type: model.TypeListeningMCQ, AnswerIndex: intp(0), Explain: "原文：Ben rode his bike to the small lake."},
		"q3": {QID: "q3", Type: model.TypeCloze, Blanks: []model.PrivateBlank{{ID: "b1", Answer: "kitchen", Accept: []string{"kitchen"}}}, Explain: "原文：helped his father clean the kitchen。"},
		"q4": {QID: "q4", Type: model.TypeCloze, Blanks: []model.PrivateBlank{{ID: "b1", Answer: "on", Accept: []string{"on"}}}, Explain: "在草地上用介词 on。"},
		"q5": {QID: "q5", Type: model.TypeReadingMCQ, AnswerIndex: intp(0), Explain: "原文：it rained all day, so he stayed at home."},
		"q6": {QID: "q6", Type: model.TypeReadingMCQ, AnswerIndex: intp(1), Explain: "原文：Ben was tired when he got home, but he was very happy."},
		"q7": {QID: "q7", Type: model.TypeReadingShort, Keywords: []string{"two", "2"}, MinKeywords: 1, MinLen: 3, MaxLen: 30, Explain: "原文：He met two friends there."},
		"q8": {QID: "q8", Type: model.TypeReadingShort, Keywords: []string{"sunny", "sun", "fine"}, MinKeywords: 1, MinLen: 3, MaxLen: 80, Explain: "原文：He hopes next weekend will be sunny too."},
	}
	vocab := []model.VocabItem{
		{Word: "rain", Lemma: "rain", Definition: "下雨"},
		{Word: "picnic", Lemma: "picnic", Definition: "野餐"},
		{Word: "sunny", Lemma: "sunny", Definition: "晴朗的"},
	}
	return Entry{Topic: "daily-life", Level: model.LevelA2, Title: title, Passage: paras, Vocab: vocab, Questions: qs, Answers: ans}
}

func b1RemoteWork() Entry {
	title := "Working from Home"
	paras := []string{
		"When Maya started her new job at a design company, her manager told her she could work from home three days a week. At first, she was excited because she could avoid the long bus ride into the city every morning.",
		"After a few weeks, however, Maya noticed a problem. She found it difficult to separate her work from her private life. She often answered emails late at night, and she rarely took a proper break during the day.",
		"So she made a simple plan. She decided to keep her laptop in a separate room and to switch it off at six every evening. She also agreed to meet her colleagues in the office once a week, which helped the team share ideas more easily.",
	}
	qs := []model.Question{
		{ID: "q1", Type: model.TypeListeningMCQ, Text: "How many days a week can Maya work from home?", Options: []model.Option{{ID: "A", Text: "Two days."}, {ID: "B", Text: "Three days."}, {ID: "C", Text: "Four days."}, {ID: "D", Text: "Every day."}}},
		{ID: "q2", Type: model.TypeListeningMCQ, Text: "What problem did Maya notice after a few weeks?", Options: []model.Option{{ID: "A", Text: "Her manager was unhappy with her work."}, {ID: "B", Text: "She could not separate work from her private life."}, {ID: "C", Text: "The bus ride became longer."}, {ID: "D", Text: "Her laptop was too old to use."}}},
		{ID: "q3", Type: model.TypeCloze, Text: "At first, Maya was ____ because she could avoid the long bus ride.", Blanks: []model.ClozeBlank{{ID: "b1", Hint: "e"}}, Bank: []string{"excited", "bored", "worried", "confused"}},
		{ID: "q4", Type: model.TypeCloze, Text: "She decided to ____ her laptop off at six every evening.", Blanks: []model.ClozeBlank{{ID: "b1", Hint: "s"}}, Bank: []string{"switch", "take", "turn", "put"}},
		{ID: "q5", Type: model.TypeReadingMCQ, Text: "Where does Maya keep her laptop now?", Options: []model.Option{{ID: "A", Text: "In a separate room."}, {ID: "B", Text: "At the office."}, {ID: "C", Text: "In her bag."}, {ID: "D", Text: "In the kitchen."}}},
		{ID: "q6", Type: model.TypeReadingMCQ, Text: "Why does Maya go to the office once a week?", Options: []model.Option{{ID: "A", Text: "To avoid the bus ride."}, {ID: "B", Text: "To meet her manager for lunch."}, {ID: "C", Text: "To help the team share ideas more easily."}, {ID: "D", Text: "To fix her laptop."}}},
		{ID: "q7", Type: model.TypeReadingShort, Text: "What type of company does Maya work for? Answer in a few words."},
		{ID: "q8", Type: model.TypeReadingShort, Text: "What time does Maya stop working in the evening? Answer in a few words."},
	}
	ans := map[string]model.PrivateAnswer{
		"q1": {QID: "q1", Type: model.TypeListeningMCQ, AnswerIndex: intp(1), Explain: "原文：she could work from home three days a week."},
		"q2": {QID: "q2", Type: model.TypeListeningMCQ, AnswerIndex: intp(1), Explain: "原文：She found it difficult to separate her work from her private life."},
		"q3": {QID: "q3", Type: model.TypeCloze, Blanks: []model.PrivateBlank{{ID: "b1", Answer: "excited", Accept: []string{"excited"}}}, Explain: "excited 表示“兴奋的”。"},
		"q4": {QID: "q4", Type: model.TypeCloze, Blanks: []model.PrivateBlank{{ID: "b1", Answer: "switch", Accept: []string{"switch", "turn"}}}, Explain: "switch/turn off 均可表示“关闭”。"},
		"q5": {QID: "q5", Type: model.TypeReadingMCQ, AnswerIndex: intp(0), Explain: "原文：keep her laptop in a separate room."},
		"q6": {QID: "q6", Type: model.TypeReadingMCQ, AnswerIndex: intp(2), Explain: "原文：which helped the team share ideas more easily."},
		"q7": {QID: "q7", Type: model.TypeReadingShort, Keywords: []string{"design", "design company"}, MinKeywords: 1, MinLen: 4, MaxLen: 80, Explain: "原文：her new job at a design company."},
		"q8": {QID: "q8", Type: model.TypeReadingShort, Keywords: []string{"six", "6", "6 pm", "six o'clock"}, MinKeywords: 1, MinLen: 3, MaxLen: 80, Explain: "原文：switch it off at six every evening."},
	}
	vocab := []model.VocabItem{
		{Word: "separate", Lemma: "separate", Definition: "分开；使分离"},
		{Word: "colleague", Lemma: "colleague", Definition: "同事"},
		{Word: "avoid", Lemma: "avoid", Definition: "避免"},
	}
	return Entry{Topic: "work", Level: model.LevelB1, Title: title, Passage: paras, Vocab: vocab, Questions: qs, Answers: ans}
}

func b1CityParks() Entry {
	title := "Why City Parks Matter"
	paras := []string{
		"City parks are often seen as simple places for rest, but their role in a healthy community is far greater. They give people space to exercise, meet neighbours and escape from traffic noise for a few hours.",
		"Researchers have found that regular visits to green spaces can reduce stress and improve concentration, especially for people who work indoors all day. Parks also help the environment: trees provide shade in summer and absorb pollution from the air.",
		"In many cities, however, parks are under pressure from new building projects. Local groups argue that public green areas should be protected, not only for today's residents but also for future generations.",
	}
	qs := []model.Question{
		{ID: "q1", Type: model.TypeListeningMCQ, Text: "What is the main topic of the passage?", Options: []model.Option{{ID: "A", Text: "The history of a famous city."}, {ID: "B", Text: "The importance of city parks."}, {ID: "C", Text: "How to build new houses."}, {ID: "D", Text: "The problems of public transport."}}},
		{ID: "q2", Type: model.TypeListeningMCQ, Text: "What can regular visits to green spaces do?", Options: []model.Option{{ID: "A", Text: "Increase traffic noise."}, {ID: "B", Text: "Reduce stress and improve concentration."}, {ID: "C", Text: "Make buildings stronger."}, {ID: "D", Text: "Lower the cost of housing."}}},
		{ID: "q3", Type: model.TypeCloze, Text: "Parks give people space to exercise, meet neighbours and ____ from traffic noise.", Blanks: []model.ClozeBlank{{ID: "b1", Hint: "e"}}, Bank: []string{"escape", "arrive", "return", "borrow"}},
		{ID: "q4", Type: model.TypeCloze, Text: "Trees provide ____ in summer and absorb pollution from the air.", Blanks: []model.ClozeBlank{{ID: "b1", Hint: "s"}}, Bank: []string{"shade", "light", "water", "paper"}},
		{ID: "q5", Type: model.TypeReadingMCQ, Text: "Who benefits especially from visiting green spaces?", Options: []model.Option{{ID: "A", Text: "People who work indoors all day."}, {ID: "B", Text: "Only young children."}, {ID: "C", Text: "Builders and engineers."}, {ID: "D", Text: "People who live in the countryside."}}},
		{ID: "q6", Type: model.TypeReadingMCQ, Text: "What is threatening city parks according to the passage?", Options: []model.Option{{ID: "A", Text: "Too much rain."}, {ID: "B", Text: "New building projects."}, {ID: "C", Text: "A lack of trees."}, {ID: "D", Text: "Traffic noise."}}},
		{ID: "q7", Type: model.TypeReadingShort, Text: "What do trees absorb from the air? Answer in one word."},
		{ID: "q8", Type: model.TypeReadingShort, Text: "Who do local groups want to protect parks for? Answer in a few words."},
	}
	ans := map[string]model.PrivateAnswer{
		"q1": {QID: "q1", Type: model.TypeListeningMCQ, AnswerIndex: intp(1), Explain: "全文讨论城市公园的重要性。"},
		"q2": {QID: "q2", Type: model.TypeListeningMCQ, AnswerIndex: intp(1), Explain: "原文：can reduce stress and improve concentration."},
		"q3": {QID: "q3", Type: model.TypeCloze, Blanks: []model.PrivateBlank{{ID: "b1", Answer: "escape", Accept: []string{"escape"}}}, Explain: "escape from 表示“逃离”。"},
		"q4": {QID: "q4", Type: model.TypeCloze, Blanks: []model.PrivateBlank{{ID: "b1", Answer: "shade", Accept: []string{"shade"}}}, Explain: "provide shade 表示“提供树荫”。"},
		"q5": {QID: "q5", Type: model.TypeReadingMCQ, AnswerIndex: intp(0), Explain: "原文：especially for people who work indoors all day."},
		"q6": {QID: "q6", Type: model.TypeReadingMCQ, AnswerIndex: intp(1), Explain: "原文：parks are under pressure from new building projects."},
		"q7": {QID: "q7", Type: model.TypeReadingShort, Keywords: []string{"pollution", "pollutants"}, MinKeywords: 1, MinLen: 5, MaxLen: 40, Explain: "原文：absorb pollution from the air."},
		"q8": {QID: "q8", Type: model.TypeReadingShort, Keywords: []string{"future generations", "future", "residents"}, MinKeywords: 1, MinLen: 4, MaxLen: 80, Explain: "原文：for today's residents but also for future generations."},
	}
	vocab := []model.VocabItem{
		{Word: "community", Lemma: "community", Definition: "社区"},
		{Word: "concentration", Lemma: "concentration", Definition: "专注力"},
		{Word: "generation", Lemma: "generation", Definition: "一代人"},
	}
	return Entry{Topic: "environment", Level: model.LevelB1, Title: title, Passage: paras, Vocab: vocab, Questions: qs, Answers: ans}
}

func b1RepairCafe() Entry {
	title := "The Repair Café"
	paras := []string{
		"In a small town in the north, a group of volunteers opened a repair café last spring. Every second Sunday, people can bring broken lamps, radios, bicycles and even clothes to the community hall, and volunteers try to fix them for free.",
		"The idea started in the Netherlands and has spread to many countries. Its supporters believe that repairing things is better than throwing them away, because it reduces waste and saves money.",
		"The café also teaches visitors practical skills. Instead of simply taking back a repaired toaster, people are encouraged to sit beside a volunteer and learn how the repair is done. Many say they feel proud when they complete a small job themselves.",
	}
	qs := []model.Question{
		{ID: "q1", Type: model.TypeListeningMCQ, Text: "How often is the repair café open?", Options: []model.Option{{ID: "A", Text: "Every Sunday."}, {ID: "B", Text: "Every second Sunday."}, {ID: "C", Text: "Every Saturday."}, {ID: "D", Text: "Once a month."}}},
		{ID: "q2", Type: model.TypeListeningMCQ, Text: "Where did the idea of repair cafés start?", Options: []model.Option{{ID: "A", Text: "In the Netherlands."}, {ID: "B", Text: "In the north of the town."}, {ID: "C", Text: "In Germany."}, {ID: "D", Text: "In the United States."}}},
		{ID: "q3", Type: model.TypeCloze, Text: "Volunteers try to ____ broken lamps and radios for free.", Blanks: []model.ClozeBlank{{ID: "b1", Hint: "f"}}, Bank: []string{"fix", "sell", "buy", "hide"}},
		{ID: "q4", Type: model.TypeCloze, Text: "Repairing things is better than ____ them away.", Blanks: []model.ClozeBlank{{ID: "b1", Hint: "t"}}, Bank: []string{"throwing", "putting", "giving", "taking"}},
		{ID: "q5", Type: model.TypeReadingMCQ, Text: "Why do supporters prefer repairing things?", Options: []model.Option{{ID: "A", Text: "It is easier than shopping."}, {ID: "B", Text: "It reduces waste and saves money."}, {ID: "C", Text: "It makes the town famous."}, {ID: "D", Text: "It helps volunteers find jobs."}}},
		{ID: "q6", Type: model.TypeReadingMCQ, Text: "What are visitors encouraged to do?", Options: []model.Option{{ID: "A", Text: "Leave their items and come back later."}, {ID: "B", Text: "Sit beside a volunteer and learn how the repair is done."}, {ID: "C", Text: "Pay for the service."}, {ID: "D", Text: "Bring new products to sell."}}},
		{ID: "q7", Type: model.TypeReadingShort, Text: "Where do people bring broken items? Answer in a few words."},
		{ID: "q8", Type: model.TypeReadingShort, Text: "How do many people feel after completing a small repair job themselves? Answer in one or two words."},
	}
	ans := map[string]model.PrivateAnswer{
		"q1": {QID: "q1", Type: model.TypeListeningMCQ, AnswerIndex: intp(1), Explain: "原文：Every second Sunday."},
		"q2": {QID: "q2", Type: model.TypeListeningMCQ, AnswerIndex: intp(0), Explain: "原文：The idea started in the Netherlands."},
		"q3": {QID: "q3", Type: model.TypeCloze, Blanks: []model.PrivateBlank{{ID: "b1", Answer: "fix", Accept: []string{"fix", "repair"}}}, Explain: "fix/repair 表示“修理”。"},
		"q4": {QID: "q4", Type: model.TypeCloze, Blanks: []model.PrivateBlank{{ID: "b1", Answer: "throwing", Accept: []string{"throwing"}}}, Explain: "throw away 表示“扔掉”，than 后接动名词。"},
		"q5": {QID: "q5", Type: model.TypeReadingMCQ, AnswerIndex: intp(1), Explain: "原文：because it reduces waste and saves money."},
		"q6": {QID: "q6", Type: model.TypeReadingMCQ, AnswerIndex: intp(1), Explain: "原文：people are encouraged to sit beside a volunteer and learn."},
		"q7": {QID: "q7", Type: model.TypeReadingShort, Keywords: []string{"community hall", "hall"}, MinKeywords: 1, MinLen: 4, MaxLen: 60, Explain: "原文：bring ... to the community hall."},
		"q8": {QID: "q8", Type: model.TypeReadingShort, Keywords: []string{"proud", "happy"}, MinKeywords: 1, MinLen: 3, MaxLen: 40, Explain: "原文：Many say they feel proud."},
	}
	vocab := []model.VocabItem{
		{Word: "volunteer", Lemma: "volunteer", Definition: "志愿者"},
		{Word: "volunteers", Lemma: "volunteer", Definition: "志愿者（复数）"},
		{Word: "encourage", Lemma: "encourage", Definition: "鼓励"},
	}
	return Entry{Topic: "community", Level: model.LevelB1, Title: title, Passage: paras, Vocab: vocab, Questions: qs, Answers: ans}
}

func b1Sleep() Entry {
	title := "The Value of Sleep"
	paras := []string{
		"Most adults know that sleep is important, yet many of them still stay up late to finish work or watch videos. Experts warn that losing sleep night after night can affect memory, mood and even physical health.",
		"During deep sleep, the brain sorts information collected during the day and stores what is useful. This is why students who study late often forget what they learned by the next morning. A short nap after lunch, however, can restore attention without disturbing the night's rest.",
		"Doctors recommend keeping a regular routine: going to bed at about the same time each night and avoiding bright screens for half an hour before sleep. Small changes like these are easier to maintain than sudden ones.",
	}
	qs := []model.Question{
		{ID: "q1", Type: model.TypeListeningMCQ, Text: "What can losing sleep affect according to experts?", Options: []model.Option{{ID: "A", Text: "Only physical health."}, {ID: "B", Text: "Memory, mood and even physical health."}, {ID: "C", Text: "Only mood."}, {ID: "D", Text: "The ability to watch videos."}}},
		{ID: "q2", Type: model.TypeListeningMCQ, Text: "What does the brain do during deep sleep?", Options: []model.Option{{ID: "A", Text: "It stops working completely."}, {ID: "B", Text: "It sorts information and stores what is useful."}, {ID: "C", Text: "It produces more energy for the next day."}, {ID: "D", Text: "It forgets everything from the day."}}},
		{ID: "q3", Type: model.TypeCloze, Text: "Many adults still ____ up late to finish work or watch videos.", Blanks: []model.ClozeBlank{{ID: "b1", Hint: "s"}}, Bank: []string{"stay", "get", "wake", "stand"}},
		{ID: "q4", Type: model.TypeCloze, Text: "Doctors recommend keeping a ____ routine.", Blanks: []model.ClozeBlank{{ID: "b1", Hint: "r"}}, Bank: []string{"regular", "random", "rapid", "rare"}},
		{ID: "q5", Type: model.TypeReadingMCQ, Text: "Why do students who study late often forget what they learned?", Options: []model.Option{{ID: "A", Text: "Because they do not like the subject."}, {ID: "B", Text: "Because the brain needs deep sleep to store information."}, {ID: "C", Text: "Because they take too many naps."}, {ID: "D", Text: "Because they watch too many videos."}}},
		{ID: "q6", Type: model.TypeReadingMCQ, Text: "Which change do doctors suggest before sleep?", Options: []model.Option{{ID: "A", Text: "Drinking strong coffee."}, {ID: "B", Text: "Avoiding bright screens for half an hour."}, {ID: "C", Text: "Exercising for two hours."}, {ID: "D", Text: "Sleeping at different times each night."}}},
		{ID: "q7", Type: model.TypeReadingShort, Text: "What kind of nap after lunch can restore attention? Answer in two or three words."},
		{ID: "q8", Type: model.TypeReadingShort, Text: "Which kind of changes are easier to maintain? Answer in one word."},
	}
	ans := map[string]model.PrivateAnswer{
		"q1": {QID: "q1", Type: model.TypeListeningMCQ, AnswerIndex: intp(1), Explain: "原文：affect memory, mood and even physical health."},
		"q2": {QID: "q2", Type: model.TypeListeningMCQ, AnswerIndex: intp(1), Explain: "原文：the brain sorts information collected during the day and stores what is useful."},
		"q3": {QID: "q3", Type: model.TypeCloze, Blanks: []model.PrivateBlank{{ID: "b1", Answer: "stay", Accept: []string{"stay"}}}, Explain: "stay up late 表示“熬夜”。"},
		"q4": {QID: "q4", Type: model.TypeCloze, Blanks: []model.PrivateBlank{{ID: "b1", Answer: "regular", Accept: []string{"regular"}}}, Explain: "a regular routine 表示“规律的作息”。"},
		"q5": {QID: "q5", Type: model.TypeReadingMCQ, AnswerIndex: intp(1), Explain: "原文：the brain sorts information ... stores what is useful；缺少深睡眠会影响记忆。"},
		"q6": {QID: "q6", Type: model.TypeReadingMCQ, AnswerIndex: intp(1), Explain: "原文：avoiding bright screens for half an hour before sleep."},
		"q7": {QID: "q7", Type: model.TypeReadingShort, Keywords: []string{"short nap", "short", "nap"}, MinKeywords: 2, MinLen: 5, MaxLen: 60, Explain: "原文：A short nap after lunch ... restore attention."},
		"q8": {QID: "q8", Type: model.TypeReadingShort, Keywords: []string{"small", "smaller"}, MinKeywords: 1, MinLen: 3, MaxLen: 30, Explain: "原文：Small changes like these are easier to maintain."},
	}
	vocab := []model.VocabItem{
		{Word: "restore", Lemma: "restore", Definition: "恢复"},
		{Word: "routine", Lemma: "routine", Definition: "常规；作息"},
		{Word: "maintain", Lemma: "maintain", Definition: "维持；坚持"},
	}
	return Entry{Topic: "health", Level: model.LevelB1, Title: title, Passage: paras, Vocab: vocab, Questions: qs, Answers: ans}
}
