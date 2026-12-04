/** Bounds judge input while keeping the cut explicit, including for embedded hosts. */
export class JudgeDiff {
    readonly text: string;
    readonly truncated: boolean;

    constructor(diff: string, alreadyTruncated = false) {
        const limit = 200000;
        const characters: string[] = [];
        let cut = false;
        for (const character of diff) {
            if (characters.length === limit) {
                cut = true;
                break;
            }
            characters.push(character);
        }
        const notice =
            '\n\n[Diff truncated at 200,000 characters; remaining changes omitted.]';
        this.text = cut
            ? characters.slice(0, limit - notice.length).join('') + notice
            : diff;
        this.truncated = alreadyTruncated || cut;
    }
}
