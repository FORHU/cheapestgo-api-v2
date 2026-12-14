// The five buttons under support.quick in the v2 storefront locale files.
// Only a whole message matches. A customer's additional words must go to the translator.
const questions = [
    ["Where's my confirmation?", '예약 확인서가 안 왔어요', '予約確認が届きません', '没有收到确认信'],
    ['When do I get my refund?', '환불은 언제 받나요?', '返金はいつ受け取れますか？', '退款什么时候到账？'],
    ['Cancel or change a booking', '예약 취소 또는 변경', '予約をキャンセル・変更', '取消或更改预订'],
    ['The price changed at checkout', '결제 단계에서 가격이 달라졌어요', '支払い画面で料金が変わりました', '结账时价格变了'],
    ['A payment problem', '결제 문제가 있어요', '支払いに問題があります', '支付出现问题'],
];

const english = new Map<string, string>();
for (const [label, ...localized] of questions) {
    for (const question of localized) english.set(question, label);
}

export function englishQuickQuestion(body: string): string | undefined {
    return english.get(body.trim().normalize('NFC'));
}
