assert_greeting() {
    test -f greeting.txt && test "$(cat greeting.txt)" = "$(cat "$1")"
}
